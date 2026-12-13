// Migration 0038: provider_endpoints.hosting (S08-083, slot on #200).
// Applies the migrations before 0038 over seeded registry rows, then 0038, and
// checks: rows unchanged in their original columns, every row reads NULL ("not
// recorded"), the schema equals a fresh install, the CHECK refuses unknown
// values, and the value is set only through updateEndpoint (versioned,
// attributed, in the history snapshot). Offline; synthetic data only.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "./d1.mjs";
import { loadRegistry, updateEndpoint, RegistryError } from "../worker/lib/provider-registry.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}
const DIR = "migrations";
const all = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const SLOT = all.filter((f) => f.startsWith("0038_"));
const body = SLOT.length === 1 ? fs.readFileSync(path.join(DIR, SLOT[0]), "utf8") : "";
check("slot 0038 holds exactly one file, 0038_endpoint_hosting.sql", SLOT.length === 1 && SLOT[0] === "0038_endpoint_hosting.sql", SLOT);
check("0038 is additive: one ADD COLUMN, no drop, rename, rebuild, update or trigger",
  /ALTER\s+TABLE\s+provider_endpoints\s+ADD\s+COLUMN\s+hosting\b/i.test(body) && !/\b(DROP|RENAME|UPDATE|INSERT|DELETE|TRIGGER)\b/i.test(body.replace(/--.*$/gm, "")), body);

const T = 1_700_000_000_000;
const before = all.filter((f) => f < "0038");
const after = all.filter((f) => f >= "0039");
function open(files) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of files) db.exec(fs.readFileSync(path.join(DIR, f), "utf8"));
  return db;
}
const schema = (db) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
  .map((r) => `${r.type}|${r.name}|${r.tbl_name}|${String(r.sql).replace(/\s+/g, " ")}`).join("\n");

// ---- upgrade over seeded data ---------------------------------------------------------
const db = open(before);
const ins = (q, ...a) => db.prepare(q).run(...a);
ins(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('hx-chain','evm','eip155:31337',?, 'FIX', ?, ?)`, "0x" + "ab".repeat(32), T, T);
ins(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('hx-owner','Fixture owner node','connector','designated_owner',?,?)`, T, T);
ins(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('hx-rpc','Fixture hosted RPC','https_rpc','third_party',?,?)`, T, T);
ins(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, last_verified_at, created_at, updated_at) VALUES ('hx-serving','hx-rpc','hx-chain','bind:FIXTURE_RPC','serving',10000,'eip155:31337',?,'pass',?,?,?)`, "0x" + "ab".repeat(32), T, T, T);
ins(`INSERT INTO provider_endpoints (id, provider_id, chain_id, created_at, updated_at) VALUES ('hx-new','hx-owner','hx-chain',?,?)`, T, T);
const cols0 = db.prepare("PRAGMA table_info(provider_endpoints)").all().map((c) => c.name);
const digest = () => createHash("sha256").update(JSON.stringify(db.prepare(`SELECT ${cols0.join(",")} FROM provider_endpoints ORDER BY id`).all())).digest("hex");
const count0 = db.prepare("SELECT COUNT(*) n FROM provider_endpoints").get().n;
const d0 = digest();
check("before 0038 there is no hosting column", !cols0.includes("hosting"));

db.exec(body);
check("after 0038 every existing row is unchanged in its original columns", digest() === d0 && db.prepare("SELECT COUNT(*) n FROM provider_endpoints").get().n === count0);
check("after 0038 every existing row reads NULL (not recorded), seeded and fixture rows alike",
  db.prepare("SELECT COUNT(*) n FROM provider_endpoints WHERE hosting IS NOT NULL").get().n === 0 && count0 >= 2, count0);
check("integrity_check ok and foreign_key_check empty after 0038",
  db.prepare("PRAGMA integrity_check").get().integrity_check === "ok" && db.prepare("PRAGMA foreign_key_check").all().length === 0);
for (const f of after) db.exec(fs.readFileSync(path.join(DIR, f), "utf8"));
check("the upgraded schema equals a fresh install", schema(db) === schema(open(all)));

const bad = (() => { try { db.prepare("UPDATE provider_endpoints SET hosting = 'datacenter' WHERE id = 'hx-new'").run(); return null; } catch (e) { return String(e.message); } })();
check("the database refuses a hosting value outside on_prem | private_vm | external_rpc", /CHECK constraint failed/i.test(bad || ""), bad);
check("each of the three recorded values is accepted",
  ["on_prem", "private_vm", "external_rpc"].every((v) => { db.prepare("UPDATE provider_endpoints SET hosting = ? WHERE id = 'hx-new'").run(v); return db.prepare("SELECT hosting FROM provider_endpoints WHERE id = 'hx-new'").get().hosting === v; }));

// ---- through the library ---------------------------------------------------------------
const d1 = new D1(DIR);
const reg0 = await loadRegistry(d1);
check("loadRegistry exposes hosting on every endpoint, NULL by default", reg0.endpoints.length > 0 && reg0.endpoints.every((e) => "hosting" in e && e.hosting === null), reg0.endpoints.slice(0, 2));
const ep = reg0.endpoints[0];
const actor = { id: "fixture:operator", label: "Infrastructure operator (fixture)" };
const up = await updateEndpoint(d1, { id: ep.id, baseVersion: ep.version, patch: { hosting: "private_vm" }, actor, reason: "record where it runs", now: T + 10 }).catch((e) => ({ error: e.code || String(e.message), version: ep.version }));
check("updateEndpoint records hosting and moves the version by one", up.hosting === "private_vm" && up.version === ep.version + 1, up);
const hist = await d1.prepare("SELECT snapshot_json, actor_id, reason FROM provider_registry_versions WHERE entity_type = 'endpoint' AND entity_id = ? AND version = ?").bind(ep.id, up.version).first();
check("the change is in the versioned history with actor and reason", hist && JSON.parse(hist.snapshot_json).hosting === "private_vm" && hist.actor_id === actor.id && hist.reason === "record where it runs", hist);
const refused = await updateEndpoint(d1, { id: ep.id, baseVersion: up.version, patch: { hosting: "datacenter" }, actor, reason: "bad value", now: T + 20 }).then(() => null, (e) => e);
const still = await d1.prepare("SELECT hosting, version FROM provider_endpoints WHERE id = ?").bind(ep.id).first();
check("an unknown value through updateEndpoint is refused and changes nothing", refused && still.hosting === "private_vm" && still.version === up.version, { refused: refused && String(refused.message), still });
const cleared = await updateEndpoint(d1, { id: ep.id, baseVersion: up.version, patch: { hosting: null }, actor, reason: "no longer known", now: T + 30 }).catch((e) => ({ error: e.code }));
check("hosting can be cleared back to not recorded (NULL), also versioned", cleared.hosting === null && cleared.version === up.version + 1);
const stale = await updateEndpoint(d1, { id: ep.id, baseVersion: up.version, patch: { hosting: "on_prem" }, actor, reason: "stale edit", now: T + 40 }).then(() => null, (e) => e);
check("a stale edit of hosting is a version conflict", stale instanceof RegistryError && stale.code === "version_conflict", stale && stale.code);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nendpoint-hosting: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
