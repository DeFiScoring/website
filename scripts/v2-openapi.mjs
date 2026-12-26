#!/usr/bin/env node
// Writes docs/api/v2/openapi.json for the proposed /v2 API (#797). Examples
// are real outputs of worker/lib/ratings-v2.js over the synthetic fixture, so
// the contract cannot drift from the code. `--check` fails if the file differs.
import { readFileSync, writeFileSync } from "node:fs";
import * as V from "../worker/lib/ratings-v2.js";
import { buildStore, quotaCounter, AUTH_A, T0 } from "../test/fixtures/distribution/store.mjs";

const OUT = new URL("../docs/api/v2/openapi.json", import.meta.url);
const { S, EX104, store } = buildStore();
const ctx = { auth: AUTH_A, quota: quotaCounter(), now: T0 + 2 * 3600_000 };
const ex = {
  asset: V.getRating(ctx, store, { kind: "asset", subject: S.asset }).body,
  protocol: V.getRating(ctx, store, { kind: "protocol", subject: S.protocol }).body,
  historical: V.getRating(ctx, store, { kind: "asset", subject: S.asset, as_of: new Date(T0 - 30 * 3600_000).toISOString() }).body,
  evidence: V.getEvidence(ctx, store, { id: EX104 }).body,
  stress: V.postStress(ctx, store, { position: S.position, shock_pct: "-15" }).body,
};
const err = (code) => ({ description: code, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" }, example: { api_version: V.API_VERSION, error: { code, message: "…" } } } } });
const errorsFor = (codes) => Object.fromEntries([...new Set(codes.map((c) => V.ERRORS[c]))].map((h) => {
  const cs = codes.filter((c) => V.ERRORS[c] === h);
  return [String(h), { ...err(cs[0]), description: cs.join(" | ") }];
}));
const dec = { type: ["string", "null"], pattern: "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$" };
const common = ["unauthenticated", "missing_scope", "wrong_environment", "not_found", "invalid_subject", "quota_exhausted", "stale", "quota_unavailable", "rights_unavailable", "purpose_denied", "purpose_unavailable"];

const spec = {
  openapi: "3.1.0",
  info: {
    title: "DeFi Scoring ratings, evidence and stress (proposed)",
    version: V.API_VERSION,
    description: "PROPOSED, not deployed (#797). Versioned independently of /api/* and /api/v1. Every response is Cache-Control: no-store. Values are decimal strings; an absent value is null with a reason and is never converted to a number. Examples are generated from synthetic fixtures.",
  },
  servers: [{ url: "https://sandbox.invalid", description: "placeholder; no server is published" }],
  security: [{ bearer: [] }],
  paths: {
    "/v2/ratings/{kind}/{subject}": { get: {
      operationId: "getRating", "x-mcp-tool": "get_rating", summary: "Rating for one subject, current or at as_of",
      parameters: [{ $ref: "#/components/parameters/kind" }, { $ref: "#/components/parameters/subject" }, { $ref: "#/components/parameters/as_of" }],
      responses: { 200: { description: "rating", content: { "application/json": { schema: { $ref: "#/components/schemas/Rating" }, examples: {
        approved: { value: ex.asset }, unavailable: { value: ex.protocol }, historical_superseded: { value: ex.historical } } } } },
        ...errorsFor([...common, "denied_book", "cross_book_evidence", "not_final", "no_revision_at_as_of", "unsupported_kind", "invalid_as_of"]) },
    } },
    "/v2/evidence/{id}": { get: {
      operationId: "getEvidence", "x-mcp-tool": "get_evidence", summary: "Evidence record behind a rating revision",
      parameters: [{ name: "id", in: "path", required: true, schema: V.INPUT_SCHEMA.evidence }],
      responses: { 200: { description: "evidence", content: { "application/json": { schema: { type: "object" }, example: ex.evidence } } },
        ...errorsFor([...common, "denied_book", "cross_book_evidence", "not_final"]) },
    } },
    "/v2/stress": { post: {
      operationId: "postStress", "x-mcp-tool": "stress_position", summary: "One bounded collateral shock on one position",
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/StressRequest" }, example: { position: S.position, shock_pct: "-15" } } } },
      responses: { 200: { description: "stressed health factor", content: { "application/json": { schema: { type: "object" }, example: ex.stress } } },
        ...errorsFor([...common, "denied_book", "cross_book_evidence", "not_final", "no_revision_at_as_of", "unsupported_kind", "invalid_body", "shock_out_of_bounds", "invalid_as_of", "parity_failed"]) },
    } },
  },
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Tenant-bound scoped key (#798). Never put a key in a URL or a chat." } },
    parameters: {
      kind: { name: "kind", in: "path", required: true, schema: V.INPUT_SCHEMA.kind },
      subject: { name: "subject", in: "path", required: true, schema: V.INPUT_SCHEMA.subject, description: "Opaque subject id; never an address." },
      as_of: { name: "as_of", in: "query", required: false, schema: V.INPUT_SCHEMA.asOf, description: "UTC; omitted means now. Future times are refused." },
    },
    headers: {
      "Retry-After": { schema: { type: "integer" } },
      "X-Quota-Remaining": { schema: { type: "integer" } },
    },
    schemas: {
      Decimal: dec,
      Rating: { type: "object", required: ["api_version", "kind", "subject", "status", "rating", "timing", "revision", "method", "digest"], properties: {
        status: { enum: [...V.STATUSES] },
        rating: { type: "object", properties: { value: dec, value_reason: { type: ["string", "null"] }, scale: { type: "string" }, direction: { enum: ["higher_is_safer", "higher_is_riskier"] } } },
      } },
      StressRequest: { type: "object", additionalProperties: false, required: ["position", "shock_pct"], properties: {
        position: V.INPUT_SCHEMA.subject,
        shock_pct: { ...V.INPUT_SCHEMA.shock, description: `Between ${V.STRESS_LIMITS.min_pct} and ${V.STRESS_LIMITS.max_pct}, at most ${V.STRESS_LIMITS.max_dp} decimals.` },
        as_of: V.INPUT_SCHEMA.asOf,
      } },
      Error: { type: "object", required: ["api_version", "error"], properties: { api_version: { type: "string" }, error: { type: "object", properties: {
        code: { enum: Object.keys(V.ERRORS) }, message: { type: "string" },
        reason: { type: "string", description: "Only with purpose_denied: the policy's own code (docs/data-contracts/purpose-policy.md)." } } } } },
    },
  },
};
const text = JSON.stringify(spec, null, 2) + "\n";
if (process.argv.includes("--check")) {
  const cur = readFileSync(OUT, "utf8");
  if (cur !== text) { console.error("docs/api/v2/openapi.json is out of date: run node scripts/v2-openapi.mjs"); process.exit(1); }
  console.log("openapi up to date");
} else { writeFileSync(OUT, text); console.log("wrote docs/api/v2/openapi.json"); }
