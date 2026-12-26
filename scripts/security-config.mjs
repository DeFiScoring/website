#!/usr/bin/env node
// Checks the owner's security settings before they are used (#238, #239, #242,
// #234). Offline: it reads values from wrangler.jsonc or a JSON file, never
// from Cloudflare. It proposes no value. An unset setting is reported with what
// the code does meanwhile, and that is not a failure.
//
//   node scripts/security-config.mjs                     wrangler.jsonc, every environment
//   node scripts/security-config.mjs --vars <file.json>  { "AUTHZ_MODE": "…", … }
//
// Exit 1 when a value is unusable or two settings contradict each other.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "./check-dryrun.mjs";
import { AUTHZ_MODES } from "../worker/lib/permissions.js";
import { STEP_UP_CLASSES, freshnessMs } from "../worker/lib/step-up.js";
import { IDENTITY_LINK_MODES, linkLifetimeMs } from "../worker/lib/identity-link.js";

const HOUR = 3600_000;
const text = (v) => (v == null ? "" : String(v));
const list = (v) => text(v).split(",").map((s) => s.trim()).filter(Boolean);
// Hosts where anyone can get a neighbouring name: a passkey must not belong to one.
const SHARED = ["pages.dev", "workers.dev", "github.io", "vercel.app", "netlify.app"];

/** What happens while each setting has no value. */
export const SETTINGS = Object.freeze({
  AUTHZ_MODE: { issue: "#239", unset: "the admin flag decides (legacy)" },
  STEP_UP_ENFORCE: { issue: "#242", unset: "no admin change asks for a confirmation, except owner recovery" },
  PASSKEY_RP_ID: { issue: "#238", unset: "no passkey step starts (503)" },
  IDENTITY_LINK_LIFETIME_MS: { issue: "#238", unset: "no identity link can be activated (503)" },
  REPORT_RETENTION_DAYS: { issue: "#234", unset: "no report is saved (503)" },
});

const CHECKS = {
  AUTHZ_MODE: (v) => (AUTHZ_MODES.includes(v) ? null : `must be exactly one of ${AUTHZ_MODES.join(", ")}; any other value refuses every admin action`),
  STEP_UP_ENFORCE: (v) => {
    const bad = list(v).filter((c) => c !== "all" && !STEP_UP_CLASSES.includes(c));
    return !list(v).length ? "names no class; every class is enforced until it is corrected" : bad.length ? `no such class: ${bad.join(", ")}; every class is enforced until it is corrected (classes: ${STEP_UP_CLASSES.join(", ")}, or all)` : null;
  },
  PASSKEY_RP_ID: (v, vars) => {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return "must be a bare lower-case host: no scheme, port, path or wildcard";
    if (/^[\d.]+$/.test(v)) return "must be a host name, not an address";
    if (SHARED.some((s) => v === s || v.endsWith("." + s))) return "is on a shared hosting domain";
    const covered = list(vars.ALLOWED_ORIGINS).some((o) => { try { const u = new URL(o); return u.protocol === "https:" && u.origin === o && (u.hostname === v || u.hostname.endsWith("." + v)); } catch { return false; } });
    return covered ? null : "covers no https origin in ALLOWED_ORIGINS, so no passkey could be used";
  },
  IDENTITY_LINK_LIFETIME_MS: (v) => (linkLifetimeMs({ IDENTITY_LINK_LIFETIME_MS: v }) == null ? "must be a whole number of milliseconds above 0"
    : Number(v) < HOUR ? "is under one hour: the unit is milliseconds, not seconds or days" : null),
  REPORT_RETENTION_DAYS: (v) => (/^[1-9]\d{0,3}$/.test(v) ? null : "must be a whole number of days from 1 to 9999"),
};

/** vars: the environment's plain-text variables. Returns { ok, settings, conflicts }. */
export function checkSecurityConfig(vars = {}) {
  const settings = Object.entries(SETTINGS).map(([name, s]) => {
    const v = text(vars[name]);
    if (v === "") return { name, issue: s.issue, state: "unset", effect: s.unset };
    const problem = CHECKS[name](v, vars);
    return problem ? { name, issue: s.issue, state: "invalid", problem } : { name, issue: s.issue, state: "valid" };
  });
  const state = (n) => settings.find((s) => s.name === n).state;
  const conflicts = [];
  if (state("STEP_UP_ENFORCE") !== "unset") {
    if (freshnessMs(vars) == null) conflicts.push("STEP_UP_ENFORCE is set without a valid STEP_UP_FRESHNESS_MS: every action of those classes is refused");
    if (vars.STEP_UP_METHODS != null && !list(vars.STEP_UP_METHODS).includes("wallet_signature")) conflicts.push("STEP_UP_ENFORCE is set while STEP_UP_METHODS allows no method: every action of those classes is refused");
  }
  const link = text(vars.IDENTITY_LINK_MODE).trim().toLowerCase();
  if (link && !IDENTITY_LINK_MODES.includes(link)) conflicts.push(`IDENTITY_LINK_MODE is not one of ${IDENTITY_LINK_MODES.join(", ")}: it is read as enforce`);
  if (link && link !== "off" && link !== "warn") {
    if (state("IDENTITY_LINK_LIFETIME_MS") !== "valid") conflicts.push("IDENTITY_LINK_MODE requires a verified identity, but IDENTITY_LINK_LIFETIME_MS is not usable: nobody can get one");
    if (text(vars.IDENTITY_LINK_OPTION).trim() === "passkey" && state("PASSKEY_RP_ID") !== "valid") conflicts.push("IDENTITY_LINK_MODE requires a passkey, but PASSKEY_RP_ID is not usable: nobody can enrol one");
  }
  return { ok: !conflicts.length && settings.every((s) => s.state !== "invalid"), settings, conflicts };
}

/** Every environment of a parsed wrangler configuration. Named environments do not inherit vars. */
export function environmentsOf(config) {
  return [["production", config.vars || {}], ...Object.entries(config.env || {}).map(([n, e]) => [n, e.vars || {}])];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const i = process.argv.indexOf("--vars");
  if (i > 0 && !process.argv[i + 1]) { console.error("--vars needs a file"); process.exit(2); }
  const envs = i > 0 ? [[process.argv[i + 1], JSON.parse(fs.readFileSync(process.argv[i + 1], "utf8"))]]
    : environmentsOf(parseJsonc(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")));
  let ok = true;
  for (const [name, vars] of envs) {
    const r = checkSecurityConfig(vars);
    ok &&= r.ok;
    console.log(`${name}: ${r.ok ? "usable" : "NOT usable"}`);
    for (const s of r.settings) console.log(`  ${s.state.padEnd(7)} ${s.name} (${s.issue})${s.effect ? ": " + s.effect : s.problem ? ": " + s.problem : ""}`);
    for (const c of r.conflicts) console.log(`  conflict ${c}`);
  }
  if (i < 0) console.log("Variables set only in the Cloudflare dashboard are not in wrangler.jsonc: check those with --vars.");
  process.exit(ok ? 0 : 1);
}
