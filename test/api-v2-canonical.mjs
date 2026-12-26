// One resolver, one OpenAPI document, one MCP schema and one authorization path for /v2 (#1025).
// Three PRs once carried overlapping copies. This fails when a second copy or a drift comes back.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as V from "../worker/lib/ratings-v2.js";
import { MCP_SCOPES, TOOL_SCOPE, OUTGOING_FIELDS } from "../worker/lib/mcp-grants.js";
import { TOOLS, MASKED } from "../worker/mcp/server.js";
import { mcpSchema, SCHEMA_PATH } from "../scripts/mcp-schema.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).trim().split("\n");

const specs = files.filter((f) => /\.(json|ya?ml)$/.test(f) && !f.startsWith("test/fixtures/") && /\/v2\/ratings/.test(read(f)) && /["']?openapi["']?\s*:/.test(read(f)));
check("one OpenAPI document describes /v2", specs.join() === "docs/api/v2/openapi.json", specs);
// Exported definitions only: a private helper that shares a name is not a second entry point.
const definers = (name) => files.filter((f) => /^worker\/.*\.js$/.test(f) && new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${name}\\b`).test(read(f)));
for (const [name, home] of Object.entries({ getRating: "worker/lib/ratings-v2.js", getEvidence: "worker/lib/ratings-v2.js", postStress: "worker/lib/ratings-v2.js", authorizeSubject: "worker/lib/ratings-v2.js",
  withheldFields: "worker/lib/ratings-v2.js", createMcpServer: "worker/mcp/server.js", grantFor: "worker/lib/mcp-grants.js", authenticate: "worker/lib/dev-keys.js" })) {
  check(`${name} is defined once, in ${home}`, definers(name).join() === home, definers(name));
}
const server = read("worker/mcp/server.js"), batch = read("worker/lib/distribution-batch.js");
check("the MCP server and the batch call the REST resolver", /import \{[^}]*getRating[^}]*\} from '\.\.\/lib\/ratings-v2\.js'/.test(server) && /import \{[^}]*getRating[^}]*\} from '\.\/ratings-v2\.js'/.test(batch), null);

const spec = JSON.parse(read("docs/api/v2/openapi.json"));
const ops = Object.values(spec.paths).flatMap((p) => Object.values(p)).filter((o) => o["x-mcp-tool"]);
check("each REST operation names its MCP tool, and the scopes agree", ops.length === 3 && ops.every((o) => TOOLS.some((t) => t.name === o["x-mcp-tool"]) && V.SCOPES.includes(MCP_SCOPES[TOOL_SCOPE[o["x-mcp-tool"]]])), ops.map((o) => o["x-mcp-tool"]));
check("the OpenAPI error codes are the resolver's", JSON.stringify(spec.components.schemas.Error.properties.error.properties.code.enum) === JSON.stringify(Object.keys(V.ERRORS)), null);
check("every masked MCP code is a resolver code", MASKED.every((c) => Object.hasOwn(V.ERRORS, c)), MASKED);
check("the committed MCP schema matches the code", read(SCHEMA_PATH) === JSON.stringify(mcpSchema(), null, 2) + "\n", null);
check("every tool has a scope and a list of outgoing fields, and nothing else does", (() => {
  const names = mcpSchema().tools.map((t) => t.name).sort().join();
  return names === Object.keys(TOOL_SCOPE).sort().join() && names === Object.keys(OUTGOING_FIELDS).sort().join();
})(), null);

const contracts = JSON.parse(read("docs/contract-index.json")).contracts;
for (const id of ["ratings-v2", "mcp-read-only", "developer-keys", "distribution", "offline-packet"]) {
  const c = contracts.filter((x) => x.id === id);
  check(`contract index: ${id} has one owner, and its files exist`, c.length === 1 && Number.isInteger(c[0].owner_issue) && c[0].files?.length > 0 && [c[0].doc, ...c[0].files].every((f) => files.includes(f)), c);
}
const owned = contracts.flatMap((c) => c.files ?? []);
check("no file is listed under two contracts", new Set(owned).size === owned.length, owned);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
