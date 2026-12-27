// The ingest Worker, `intel-ingest` (T17, #1070; INT-013, #1081).
//
//   POST /ingest   authenticated ingestion (tools/intel/lib/ingest-role.mjs)
//
// The only intel Worker meant to be reached from outside. Its config
// (tools/intel/infra/wrangler.ingest.jsonc) binds the quarantine bucket and
// the queue's producer, nothing else, and it refuses to run with more. It has
// no route yet and no deploy path (docs/intel/owner-readiness.md), and both
// switches ship off, so /ingest answers 503.
//
// It imports nothing outside tools/intel (threat T15).
import { checkEnvironment, createResponder, DEFAULT_PATH } from "../lib/ingest.js";
import { ingestRole } from "../lib/ingest-role.mjs";

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== DEFAULT_PATH) return createResponder().refuse("not_found");
    // The switches come first, so a stopped Worker touches no store.
    const e = checkEnvironment(env);
    if (!e.ok) return createResponder().refuse(e.code, {}, { code: e.reason });
    return ingestRole(env).fetch(request, env);
  },
};
