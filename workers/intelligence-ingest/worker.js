// INT-013 (#1081): deployable entry of the intelligence ingestion Worker.
// The logic is in handler.js; see docs/intelligence/ingest-worker.md.
import { createIngestHandler, SCHEMAS } from "./handler.js";

export default createIngestHandler({ registry: SCHEMAS });
