#!/usr/bin/env node
// Checks the Chain History Worker's configuration offline (#1875). It reads
// files only: no Cloudflare API, no credential, no change.
//
//   node scripts/history-infra-check.mjs          the config says what the manifest says, and shares nothing with the site
//   node scripts/history-infra-check.mjs --ready  also lists what blocks provisioning; exit 1 while anything does
//   node scripts/history-infra-check.mjs --table  prints the wiring table of the design document
//
// Exit 0 when the check passes, 1 when it does not. Problems name a place, never a value.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadWrangler } from "./footprint.mjs";
import { wanted } from "../tools/history/lib/manifest.js";
import { createPools } from "../tools/history/lib/pools.js";
import { DEFAULT_LIMITS } from "../worker/lib/chain/connector/protocol.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG = path.join(root, "tools/history/infra/wrangler.jsonc");
export const MANIFEST = path.join(root, "tools/history/infra/manifest.v1.json");
export const load = () => ({
  config: loadWrangler(CONFIG), manifest: JSON.parse(fs.readFileSync(MANIFEST, "utf8")), site: loadWrangler(),
});

const ENVIRONMENTS = ["dev", "staging", "production"];
const TYPES = ["d1", "r2", "queue", "durable_object", "service"];
const TOP = ["$schema", "name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls", "env"];
const PLACEHOLDER = /^UNPROVISIONED-/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const strings = (v) => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
/** Names and ids of the resources one environment block uses, without the Workers it calls. */
const resources = (c) => [
  c.name, ...(c.d1_databases ?? []).flatMap((d) => [d.database_name, d.database_id]), ...(c.kv_namespaces ?? []).map((k) => k.id),
  ...(c.r2_buckets ?? []).map((b) => b.bucket_name), ...(c.queues?.producers ?? []).map((q) => q.queue),
  ...(c.queues?.consumers ?? []).flatMap((q) => [q.queue, q.dead_letter_queue]),
].filter(Boolean);

/** Problems as "<code>: <place>". Empty when the design holds. */
export function check({ config, manifest: m, site }) {
  const out = [];
  const bad = (code, where) => out.push(`${code}: ${where}`);
  // 1. The manifest on its own, so that changing both files together is caught too.
  if (!isDeepStrictEqual(m.environments, ENVIRONMENTS)) bad("environments", "manifest");
  if (m.hold !== true && m.status === "design") bad("hold_released_on_a_design", "manifest.hold");
  if (!isDeepStrictEqual(m.vars, { HISTORY_DISPATCH: "off", HISTORY_BACKFILL_STATE: "stopped" })) bad("does_not_start_switched_off", "manifest.vars");
  for (const b of m.bindings) {
    if (!/^HISTORY_[A-Z]+$/.test(b.name) || !TYPES.includes(b.type)) bad("binding_not_allowed", b.name);
    if (b.type !== "durable_object" && !/^chain-history-[a-z]+$/.test(b.resource ?? "")) bad("resource_name", b.name);
  }
  if (new Set(m.bindings.map((b) => b.name)).size !== m.bindings.length) bad("binding_listed_twice", "manifest.bindings");
  // The only thing of the site this Worker may reach, and only in production.
  if (!isDeepStrictEqual(m.shared_services, { production: { HISTORY_AUTHORITY: site.name } })) bad("shared_service_not_allowed", "manifest.shared_services");
  try {
    createPools(m.pools, DEFAULT_LIMITS.maxInflight);
    if (!(m.pools.scoring >= m.pools.user_reads && m.pools.user_reads >= m.pools.backfill)) bad("scoring_is_not_the_largest_pool", "manifest.pools");
  } catch { bad("pools_do_not_fit_a_session", "manifest.pools"); }

  // 2. The config says exactly what the manifest says.
  for (const k of Object.keys(config)) if (!TOP.includes(k)) bad("top_level_must_bind_nothing", k);
  if (config.name !== m.worker || config.workers_dev !== false || config.preview_urls !== false) bad("top_level", "name, workers_dev or preview_urls");
  if (!isDeepStrictEqual(Object.keys(config.env ?? {}), ENVIRONMENTS)) bad("environments", "config.env");
  const ids = new Set(), seen = new Map();
  for (const env of ENVIRONMENTS) {
    const have = config.env?.[env];
    if (!have) continue;
    const want = wanted(m, env);
    const plain = { ...have, d1_databases: (have.d1_databases ?? []).map(({ database_id: _, ...d }) => d) };
    for (const k of new Set([...Object.keys(want), ...Object.keys(plain)])) if (!isDeepStrictEqual(plain[k], want[k])) bad("differs_from_manifest", `${env}.${k}`);
    // 3. Nothing is shared between two environments.
    for (const d of have.d1_databases ?? []) {
      if (!PLACEHOLDER.test(d.database_id ?? "") && !UUID.test(d.database_id ?? "")) bad("database_id", env);
      if (ids.has(d.database_id)) bad("database_shared_by_two_environments", env);
      ids.add(d.database_id);
    }
    for (const r of new Set(resources(have))) { if (seen.has(r)) bad("resource_shared_by_two_environments", `${seen.get(r)} and ${env}`); seen.set(r, env); }
  }
  // 4. Nothing of the site, and nothing that must stay out of the repository.
  const siteHas = new Set([site, ...Object.values(site.env ?? {})].flatMap(resources));
  for (const [r, env] of seen) if (siteHas.has(r)) bad("resource_of_the_site", env);
  if (JSON.stringify(config).includes('"account_id"')) bad("account_id_in_config", "config");
  if (site.account_id && strings(config).includes(site.account_id)) bad("account_id_in_config", "config");
  return out;
}

/** What still blocks provisioning. A design always has some. */
export function blockers({ config, manifest: m }) {
  const out = Object.keys(m.decisions).filter((k) => m.decisions[k] === null).map((k) => "not_decided: " + k);
  if (m.hold !== false) out.push("infrastructure_hold: manifest.hold");
  for (const env of ENVIRONMENTS) if ((config.env[env]?.d1_databases ?? []).some((d) => PLACEHOLDER.test(d.database_id))) out.push("not_provisioned: " + env);
  return out;
}

/** The wiring of every environment beside what exists today, which is nothing. */
export function table({ config, manifest: m }) {
  const row = (cells) => `| ${cells.join(" | ")} |`, code = (s) => "`" + s + "`";
  const nameOf = (c, b) => ({
    d1: () => c.d1_databases.find((x) => x.binding === b.name)?.database_name, r2: () => c.r2_buckets.find((x) => x.binding === b.name)?.bucket_name,
    queue: () => c.queues.producers.find((x) => x.binding === b.name)?.queue, service: () => c.services.find((x) => x.binding === b.name)?.service,
    durable_object: () => c.durable_objects.bindings.find((x) => x.name === b.name)?.class_name,
  })[b.type]();
  return [
    row(["Binding", "Type", "Today", ...ENVIRONMENTS.map((e) => "+ " + e), "Holds"]), row(Array(6 + 1).fill("---")),
    ...m.bindings.map((b) => row([code(b.name), b.type, "—", ...ENVIRONMENTS.map((e) => code(nameOf(config.env[e], b))), b.holds])),
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = load(), problems = check(all);
  problems.forEach((p) => console.error(p));
  if (process.argv.includes("--table")) console.log(table(all));
  else if (!problems.length) console.log("chain history infrastructure: the config matches the manifest");
  const blocked = process.argv.includes("--ready") ? blockers(all) : [];
  blocked.forEach((b) => console.log("blocked by " + b));
  process.exitCode = problems.length || blocked.length ? 1 : 0;
}
