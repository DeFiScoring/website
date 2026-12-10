// Isolation guard for the load-test driver (#203).
//
// The driver must never send load to production. This module decides, before
// any request is made, whether a target is provably isolated. It reads the
// production identity from wrangler.jsonc itself, so a renamed route or a new
// binding is picked up without editing this file:
//
//   - every route pattern host (defiscoring.com, www.defiscoring.com);
//   - the worker's own workers.dev host (<name>.<account>.workers.dev);
//   - every KV namespace id and D1 database id declared at the top level.
//
// A target is refused (run state "invalid") when its host is one of those,
// when it declares a binding id that equals a production id, when it reports
// ENVIRONMENT=production, or when a remote target declares no bindings at all:
// isolation that cannot be shown is treated as absent.

import { readFileSync } from "node:fs";

// Strips // and /* */ comments and trailing commas outside strings.
export function parseJsonc(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") { out += text[++i] ?? ""; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export function productionIdentity(wrangler) {
  const hosts = new Set();
  for (const r of wrangler.routes || []) {
    const pattern = typeof r === "string" ? r : r.pattern;
    if (!pattern) continue;
    hosts.add(pattern.replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\./, "").toLowerCase());
  }
  const ids = new Map();
  for (const kv of wrangler.kv_namespaces || []) if (kv.id) ids.set(kv.id, kv.binding);
  for (const db of wrangler.d1_databases || []) if (db.database_id) ids.set(db.database_id, db.binding);
  for (const b of wrangler.r2_buckets || []) if (b.bucket_name) ids.set(b.bucket_name, b.binding);
  return { name: String(wrangler.name || "").toLowerCase(), hosts, ids };
}

export function loadProductionIdentity(path = new URL("../../wrangler.jsonc", import.meta.url)) {
  return productionIdentity(parseJsonc(readFileSync(path, "utf8")));
}

function isProductionHost(host, ident) {
  // A trailing dot (fully qualified name) resolves to the same host.
  const h = String(host || "").toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
  if (!h) return false;
  if (ident.hosts.has(h)) return true;
  for (const p of ident.hosts) if (h.endsWith("." + p)) return true;
  // <worker-name>.<account-subdomain>.workers.dev serves the production Worker.
  const labels = h.split(".");
  if (h.endsWith(".workers.dev") && labels[0] === ident.name) return true;
  return false;
}

// target: { kind: "local" | "http", url?, bindings?: {NAME: id}, vars?: {ENVIRONMENT} }
// Returns { ok, reasons[] }. Never throws on bad input: a malformed target is
// refused with a reason.
export function checkIsolation(target, ident) {
  const reasons = [];
  if (!target || (target.kind !== "local" && target.kind !== "http")) {
    return { ok: false, reasons: ["unknown_target_kind"] };
  }
  const envName = target.vars?.ENVIRONMENT;
  if (envName === "production") reasons.push("environment_is_production");

  if (target.kind === "http") {
    let url;
    try { url = new URL(target.url); } catch { return { ok: false, reasons: ["invalid_target_url"] }; }
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      reasons.push("non_https_remote_target");
    }
    if (isProductionHost(url.host, ident)) reasons.push("production_hostname:" + url.hostname);
    const declared = Object.entries(target.bindings || {});
    if (declared.length === 0) reasons.push("bindings_not_declared");
  }
  for (const [name, id] of Object.entries(target.bindings || {})) {
    if (ident.ids.has(String(id))) reasons.push("production_binding:" + name);
  }
  return { ok: reasons.length === 0, reasons };
}
