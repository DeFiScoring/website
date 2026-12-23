#!/usr/bin/env node
// Deployed footprint and non-production preflight (#202, #193).
//
//   node scripts/footprint.mjs                 release record: bindings and platform
//                                              features in wrangler.jsonc, checked
//                                              against the prerequisites register
//   node scripts/footprint.mjs --preflight NAME   is wrangler env NAME a usable
//                                              isolated non-production environment?
//
// Release record (#202 acceptance): every binding type wrangler.jsonc uses is
// either adopted for phase one or gated by a register row that is approved.
// A binding type gated by an undecided or declined row fails the record, so a
// dependency on a later prerequisite cannot arrive as a config edit.
//
// Preflight (the isolated-environment row's evidence before use, #80, #203):
// the named env exists, says it is not production, has its own id for every
// KV, D1, R2 and queue binding, serves no production hostname, and keeps
// ingestion off unless it is explicitly allowed on an isolated database.
// Read-only: it inspects the file and changes nothing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseJsonc(text) {
  let out = "", inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { out += c; if (c === "\\") { out += text[++i] ?? ""; continue; } if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// Binding types adopted for phase one: what the Worker uses today (#193's
// decision record lists the same set as M0/M1). Anything else needs a row.
export const PHASE_ONE = Object.freeze(["kv_namespaces", "d1_databases", "ai", "assets", "triggers.crons", "observability", "vars", "version_metadata"]);

// Binding types gated by a register row (docs/architecture/prerequisites.json).
export const GATED = Object.freeze({
  r2_buckets: "paid-platform-features",
  queues: "paid-platform-features",
  durable_objects: "paid-platform-features",
  vectorize: "paid-platform-features",
  hyperdrive: "connector-network-path",
  env: "isolated-environment",
});

const KNOWN = new Set([...PHASE_ONE, ...Object.keys(GATED)]);
// Wrangler keys that are configuration, not bindings or platform features.
const CONFIG = new Set(["$schema", "name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "routes", "triggers", "account_id", "preview_urls", "upload_source_maps", "placement", "limits", "build", "rules", "minify", "keep_vars", "send_metrics"]);

export function bindingTypes(w) {
  const used = [];
  for (const [k, v] of Object.entries(w)) {
    if (CONFIG.has(k)) continue;
    if (Array.isArray(v) ? v.length === 0 : v == null) continue;
    used.push(k);
  }
  if (w.triggers?.crons?.length) used.push("triggers.crons");
  return used.sort();
}

export function releaseRecord(w, register) {
  const rows = Object.fromEntries((register.rows || []).map((r) => [r.id, r]));
  const used = bindingTypes(w);
  const findings = [];
  for (const t of used) {
    if (PHASE_ONE.includes(t)) continue;
    const rowId = GATED[t];
    if (!rowId) { findings.push({ type: t, problem: "unclassified_binding_type" }); continue; }
    const row = rows[rowId];
    if (!row) findings.push({ type: t, row: rowId, problem: "register_row_missing" });
    else if (row.status !== "approved") findings.push({ type: t, row: rowId, problem: `register_row_${row.status}` });
  }
  return {
    record: "defiscoring.release-footprint/1",
    worker: w.name ?? null,
    bindings_used: used,
    crons: w.triggers?.crons ?? [],
    phase_one: used.filter((t) => PHASE_ONE.includes(t)),
    beyond_phase_one: used.filter((t) => !PHASE_ONE.includes(t)),
    findings,
    ok: findings.length === 0,
    statement: findings.length === 0
      ? "No binding or platform feature in use depends on an undecided or declined register row."
      : "A binding or platform feature in use depends on a register row that is not approved.",
  };
}

function productionIds(w) {
  const ids = new Map();
  for (const kv of w.kv_namespaces || []) { if (kv.id) ids.set(kv.id, "kv:" + kv.binding); if (kv.preview_id) ids.set(kv.preview_id, "kv-preview:" + kv.binding); }
  for (const d of w.d1_databases || []) { if (d.database_id) ids.set(d.database_id, "d1:" + d.binding); if (d.database_name) ids.set("name:" + d.database_name, "d1-name:" + d.binding); }
  for (const b of w.r2_buckets || []) if (b.bucket_name) ids.set("bucket:" + b.bucket_name, "r2:" + b.binding);
  for (const q of w.queues?.producers || []) if (q.queue) ids.set("queue:" + q.queue, "queue:" + q.binding);
  return ids;
}

function productionHosts(w) {
  const hosts = new Set();
  for (const r of w.routes || []) {
    const p = typeof r === "string" ? r : r.pattern || r.zone_name;
    if (p) hosts.add(p.replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\./, "").toLowerCase());
    if (r && r.zone_name) hosts.add(r.zone_name.toLowerCase());
  }
  return hosts;
}

export function preflight(w, name) {
  const reasons = [];
  const e = w.env?.[name];
  if (!e) return { env: name, ready: false, reasons: ["env_missing"], register_row: "isolated-environment" };
  const vars = e.vars || {};
  if (!vars.ENVIRONMENT) reasons.push("environment_var_missing");
  else if (vars.ENVIRONMENT === "production") reasons.push("environment_is_production");

  // Bindings are not inherited by a wrangler env: each must be declared, and
  // none may reuse a production id or name.
  const prod = productionIds(w);
  const own = [];
  for (const kv of e.kv_namespaces || []) own.push([kv.id, "kv:" + kv.binding], [kv.preview_id, "kv-preview:" + kv.binding]);
  for (const d of e.d1_databases || []) own.push([d.database_id, "d1:" + d.binding], [d.database_name && "name:" + d.database_name, "d1-name:" + d.binding]);
  for (const b of e.r2_buckets || []) own.push([b.bucket_name && "bucket:" + b.bucket_name, "r2:" + b.binding]);
  for (const q of e.queues?.producers || []) own.push([q.queue && "queue:" + q.queue, "queue:" + q.binding]);
  for (const [id, label] of own) if (id && prod.has(id)) reasons.push("shares_production_binding:" + label);
  const prodBindings = new Set([...(w.kv_namespaces || []).map((x) => "kv:" + x.binding), ...(w.d1_databases || []).map((x) => "d1:" + x.binding)]);
  const envBindings = new Set([...(e.kv_namespaces || []).map((x) => "kv:" + x.binding), ...(e.d1_databases || []).map((x) => "d1:" + x.binding)]);
  for (const b of prodBindings) if (!envBindings.has(b)) reasons.push("binding_not_declared:" + b);

  const hosts = productionHosts(w);
  for (const r of e.routes || []) {
    const p = (typeof r === "string" ? r : r.pattern || "").replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\./, "").toLowerCase();
    if (p && [...hosts].some((h) => p === h || p.endsWith("." + h))) reasons.push("production_route:" + p);
  }
  if (vars.INGEST_ENABLED === "1" && vars.INGEST_ALLOW_NON_PRODUCTION !== "1") reasons.push("ingest_enabled_without_non_production_allowance");
  if (vars.INGEST_ALLOW_NON_PRODUCTION === "1" && reasons.some((r) => r.startsWith("shares_production_binding:d1"))) reasons.push("ingest_allowed_on_production_database");
  return { env: name, ready: reasons.length === 0, reasons, register_row: "isolated-environment" };
}

export const loadWrangler = (p = path.join(root, "wrangler.jsonc")) => parseJsonc(fs.readFileSync(p, "utf8"));
export const loadRegister = () => JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/prerequisites.json"), "utf8"));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const w = loadWrangler();
  const i = process.argv.indexOf("--preflight");
  const out = i > 0 ? preflight(w, process.argv[i + 1]) : releaseRecord(w, loadRegister());
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok === false || out.ready === false ? 1 : 0);
}
