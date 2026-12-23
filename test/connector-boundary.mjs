// Connector read boundary (#843 "never invoke a paid fallback through MCP", #867, #869).
// Static import graph of the proposed MCP entry and frozen read modules, plus
// behaviour on fixtures. No network.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as V from "../worker/lib/portfolio-cutoff.js";
import * as M from "../worker/lib/portfolio-membership.js";
import * as L from "../worker/lib/loan-health.js";
import * as C from "../worker/lib/model-compare.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };

// Modules a connector read is allowed to call (pure projections over sealed state).
const READ_MODULES = ["portfolio-cutoff.js", "portfolio-membership.js", "loan-health.js", "model-compare.js", "flow-reconcile.js"].map((f) => resolve("worker/lib", f));
READ_MODULES.push(resolve("worker/mcp/server.js"));
// Anything that can spend, quote, plan inference or reach the network.
const PAID = [/usage-ledger\.js$/, /usage-pricebook\.js$/, /agent-plan\.js$/];
const graph = (entry, seen = new Set()) => {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const src = readFileSync(entry, "utf8");
  for (const m of src.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"](\.[^'"]+)['"]/gm)) graph(resolve(dirname(entry), m[1]), seen);
  for (const m of src.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) graph(resolve(dirname(entry), m[1]), seen);
  return seen;
};

console.log("check 46: connector reads cannot reach a paid path");
const reach = new Set(READ_MODULES.flatMap((m) => [...graph(m)]));
check("46: (control) the graph walk follows imports and does detect a paid module", [...reach].some((f) => f.endsWith("pi-hash.js")) && [...graph(resolve("worker/lib/agent-plan.js"))].some((f) => PAID[1].test(f)), [...reach]);
check("46: no read module imports the payer ledger, the price book or the plan compiler", ![...reach].some((f) => PAID.some((p) => p.test(f))), [...reach].filter((f) => PAID.some((p) => p.test(f))));
const srcs = [...reach].map((f) => [f, readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")]);
check("46: no read module calls fetch, an AI binding or a provider fallback", srcs.every(([, s]) => !/\bfetch\s*\(|env\.AI\b|\.run\(\s*['"]@cf\//.test(s)), srcs.filter(([, s]) => /\bfetch\s*\(|env\.AI\b/.test(s)).map(([f]) => f));
check("46: no read module exports a reserve, dispatch, charge or fallback operation",
  [V, M, L, C].every((mod) => !Object.keys(mod).some((k) => /reserve|dispatch|charge|settle|fallback|bill/i.test(k))), null);

console.log("check 47: an assistant projection makes no egress claim");
{
  let book = M.emptyBook("bk_1", "t_1");
  book = M.applyChange(book, { op: "join", chain: 1, address: "0x" + "a1".repeat(20), source: "linked", effective_at: 1, known_at: 1 }, { tenant_id: "t_1", expected_version: 0 }).book;
  const snap = M.snapshotAt(book, 10);
  const view = V.sealView({ tenant_id: "t_1", snapshot: snap, membership_version: book.version, cutoff: 10, policy: { revision: "p1", supported_chains: ["eip155:1"] },
    reads: [{ kind: "wallet", key: snap.members[0].account_id, outcome: "ok", observed_at: 5, rows: [{ asset_id: "ast_eth", quantity: "1" }], input_hash: "i1" }] });
  const forAssistant = V.clientProjection(view, "assistant"), forBrowser = V.clientProjection(view, "browser");
  check("47: the assistant receives exactly what the browser receives", JSON.stringify(forAssistant) === JSON.stringify(forBrowser), null);
  check("47: the projection carries no destination, disclosure or 'sent' record", !/destination|disclos|sent_to|egress|shared_with/i.test(JSON.stringify(forAssistant)), forAssistant);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
