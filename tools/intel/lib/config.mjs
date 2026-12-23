// Read the intelligence Wrangler config and derive local-emulation options
// from it (INT-002, #1070). Self-contained: node built-ins only, nothing from
// worker/ or scripts/, so the intelligence tree stays independent (T15).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const INTEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(INTEL_ROOT, "..", "..");
export const CONFIG_PATH = path.join(INTEL_ROOT, "infra", "wrangler.jsonc");
/** The ingest Worker's own config (T17). */
export const INGEST_CONFIG_PATH = path.join(INTEL_ROOT, "infra", "wrangler.ingest.jsonc");
export const BINDINGS_PATH = path.join(INTEL_ROOT, "contracts", "bindings.v1.json");

// JSONC: strip // and /* */ comments outside strings, then trailing commas.
export function parseJsonc(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") { out += n ?? ""; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
    } else if (c === '"') { inStr = true; out += c; i++; }
    else if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; }
    else if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; }
    else { out += c; i++; }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export const readConfig = (file = CONFIG_PATH) => parseJsonc(fs.readFileSync(file, "utf8"));
export const readBindings = (file = BINDINGS_PATH) => JSON.parse(fs.readFileSync(file, "utf8"));

// Normalised binding list of a Wrangler config: [{binding, type, resource, id?, ...}].
// Unknown top-level binding keys are reported as their own type, so a
// validator can refuse them rather than miss them.
export function configBindings(cfg) {
  const out = [];
  for (const d of cfg.d1_databases || []) out.push({ binding: d.binding, type: "d1", resource: d.database_name, id: d.database_id });
  for (const b of cfg.r2_buckets || []) out.push({ binding: b.binding, type: "r2", resource: b.bucket_name, jurisdiction: b.jurisdiction });
  for (const p of cfg.queues?.producers || []) out.push({ binding: p.binding, type: "queue-producer", resource: p.queue });
  for (const c of cfg.queues?.consumers || []) out.push({ binding: null, type: "queue-consumer", resource: c.queue, dead_letter_queue: c.dead_letter_queue, max_retries: c.max_retries, max_batch_size: c.max_batch_size });
  for (const k of cfg.kv_namespaces || []) out.push({ binding: k.binding, type: "kv", resource: k.id, id: k.id });
  if (cfg.ai) out.push({ binding: cfg.ai.binding, type: "ai", resource: null });
  for (const s of cfg.services || []) out.push({ binding: s.binding, type: "services", resource: s.service });
  for (const d of cfg.durable_objects?.bindings || []) out.push({ binding: d.name, type: "durable_objects", resource: d.class_name });
  for (const a of cfg.analytics_engine_datasets || []) out.push({ binding: a.binding, type: "analytics_engine", resource: a.dataset });
  for (const h of cfg.hyperdrive || []) out.push({ binding: h.binding, type: "hyperdrive", resource: h.id, id: h.id });
  for (const v of cfg.vectorize || []) out.push({ binding: v.binding, type: "vectorize", resource: v.index_name });
  for (const d of cfg.dispatch_namespaces || []) out.push({ binding: d.binding, type: "dispatch_namespaces", resource: d.namespace });
  for (const m of cfg.mtls_certificates || []) out.push({ binding: m.binding, type: "mtls_certificates", resource: m.certificate_id, id: m.certificate_id });
  for (const e of cfg.send_email || []) out.push({ binding: e.name, type: "send_email", resource: e.destination_address ?? null });
  if (cfg.browser) out.push({ binding: cfg.browser.binding, type: "browser", resource: null });
  if (cfg.assets) out.push({ binding: cfg.assets.binding ?? null, type: "assets", resource: cfg.assets.directory ?? null });
  return out;
}

// Miniflare (v4) options for local emulation, derived from the config rather
// than copied, so the smoke test exercises the same binding set. No
// persistence; every outbound fetch is refused. Emulation always reports the
// INT-004 local environment, never the deployed one it was derived from.
export function miniflareOptions(cfg, { configPath = CONFIG_PATH, localEnvironment = "intel-local", scriptPath } = {}) {
  const dir = path.dirname(configPath);
  const opts = {
    name: cfg.name,
    modules: true,
    scriptPath: scriptPath ?? path.resolve(dir, cfg.main),
    ...(scriptPath ? { modulesRoot: path.dirname(scriptPath) } : {}),
    compatibilityDate: cfg.compatibility_date,
    compatibilityFlags: cfg.compatibility_flags || [],
    bindings: { ...(cfg.vars || {}) },
    d1Databases: {},
    r2Buckets: {},
    queueProducers: {},
    queueConsumers: {},
    outboundService: () => new Response("outbound disabled in local emulation", { status: 503 }),
  };
  if ("INTEL_ENVIRONMENT" in opts.bindings) opts.bindings.INTEL_ENVIRONMENT = localEnvironment;
  for (const d of cfg.d1_databases || []) opts.d1Databases[d.binding] = d.database_id;
  for (const b of cfg.r2_buckets || []) opts.r2Buckets[b.binding] = b.bucket_name;
  for (const p of cfg.queues?.producers || []) opts.queueProducers[p.binding] = { queueName: p.queue };
  for (const c of cfg.queues?.consumers || []) {
    opts.queueConsumers[c.queue] = { maxBatchSize: c.max_batch_size, maxBatchTimeout: 0, maxRetries: c.max_retries, deadLetterQueue: c.dead_letter_queue, retryDelay: 0 };
  }
  return opts;
}
