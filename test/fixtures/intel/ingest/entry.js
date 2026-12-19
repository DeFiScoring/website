// Test-only entry for test/intel-ingest.mjs: the real ingestion handler
// (tools/intel/lib/ingest.js) with a synthetic record schema (not an INT-007
// schema), the INT-018 in-memory nonce store, the INT-016 quarantine over the
// workerd R2 binding with an in-memory manifest, and log lines kept in memory
// so the test can read them back. Never deployed.
import { createIngestHandler } from "../../../../tools/intel/lib/ingest.js";
import { createRegistry } from "../../../../tools/intel/lib/validate.js";
import { loadKeyring, memoryNonceStore } from "../../../../tools/intel/lib/signature.js";
import { createQuarantine, r2Objects, memoryManifest, defaultQuarantinePolicy } from "../../../../tools/intel/lib/quarantine.js";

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
const manifest = memoryManifest();
const nonces = memoryNonceStore();
let authenticated = null;
const handler = createIngestHandler({
  registry,
  keyring: (env) => loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS)),
  nonces,
  limits: { maxBatchBytes: 65536 },
  sink: (l) => lines.push(l),
  // The authorizer binds the declared quarantine identity to the verified
  // key, as docs/intel/quarantine.md requires; ingest.js passes exactly that.
  quarantine: (env) => createQuarantine({ objects: r2Objects(env.INTEL_QUARANTINE), manifest, authorize: (id, action) => defaultQuarantinePolicy(id, action) && id.role === "collector" }),
});

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    if (u.hostname === "test-control.invalid") {
      if (u.pathname === "/logs") return Response.json(lines);
      if (u.pathname === "/list") return Response.json((await env.INTEL_QUARANTINE.list()).objects.map((o) => o.key));
      if (u.pathname === "/object") {
        const o = await env.INTEL_QUARANTINE.get(u.searchParams.get("key"));
        return new Response(o ? await o.arrayBuffer() : null, { status: o ? 200 : 404 });
      }
      if (u.pathname === "/provenance") return Response.json(await manifest.listProvenance(u.searchParams.get("digest")));
      if (u.pathname === "/create-only") {
        // Does workerd's R2 honour onlyIf etagDoesNotMatch "*" (INT-016's open question)?
        const key = "probe/create-only";
        const first = await env.INTEL_QUARANTINE.put(key, "one", { onlyIf: { etagDoesNotMatch: "*" } });
        const second = await env.INTEL_QUARANTINE.put(key, "two", { onlyIf: { etagDoesNotMatch: "*" } });
        const now = await (await env.INTEL_QUARANTINE.get(key)).text();
        await env.INTEL_QUARANTINE.delete(key);
        return Response.json({ first: first !== null, second_refused: second === null, kept: now });
      }
    }
    return handler.fetch(request, env, ctx);
  },
};
