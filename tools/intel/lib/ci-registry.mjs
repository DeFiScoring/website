// The record schemas both intel Workers validate against: INT-007 CI records
// wrapped in the INT-014 envelope. Shared, so ingest and the processor can
// never accept different things.
import CI_CONTRACT from "../contracts/ci-records.v1.json" with { type: "json" };
import { registerCiRecords } from "./ci-envelope.js";
import { createRegistry } from "./validate.js";

export const REGISTRY = registerCiRecords(createRegistry(), CI_CONTRACT).freeze();
