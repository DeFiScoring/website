// The owner's security settings: a typing error must never widen access, and
// scripts/security-config.mjs names it before it is used (#238, #239, #242, #234).
// Every value here is a fixture, not a proposal.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { authorize, PERMISSIONS, AUTHZ_MODES } from "../worker/lib/permissions.js";
import { isEnforced, STEP_UP_CLASSES, STEP_UP_POLICY } from "../worker/lib/step-up.js";
import { checkSecurityConfig, environmentsOf, SETTINGS } from "../scripts/security-config.mjs";
import { parseJsonc } from "../scripts/check-dryrun.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500))); };
const actions = Object.keys(PERMISSIONS);
const admin = { id: "usr_a", is_admin: 1, assignments: [] };
const owner = { id: "usr_o", is_admin: 1, assignments: [{ role_id: "owner", status: "active", scope_json: null, expires_at: null }] };

/* ---------- AUTHZ_MODE ---------- */
for (const mode of ["role", "Roles", "ROLES", " roles", "roles ", "true", "1", "off", "legacy,roles", "constructor", null, 0, {}]) {
  const allowed = [admin, owner].flatMap((p) => actions.filter((a) => authorize(p, a, {}, { mode }).allow));
  check(`AUTHZ_MODE ${JSON.stringify(mode)}: nothing is allowed, to the admin flag or to an owner`, allowed.length === 0 && authorize(admin, "users.read", {}, { mode }).reason === "authz_mode_invalid", allowed);
}
check("unset still means legacy, and each real mode still decides", authorize(admin, "users.read").allow && AUTHZ_MODES.every((m) => authorize(m === "legacy" ? admin : owner, "audit.read", {}, { mode: m }).allow));

{
  // Through the gate itself, as a route calls it.
  const { requirePermission } = await import("../worker/lib/admin.js"), { signSessionToken } = await import("../worker/lib/auth.js"), { D1 } = await import("./d1.mjs");
  const db = new D1("./migrations"), wallet = "0x" + "a1".repeat(20), KEY = "test-session-key";
  db.db.prepare("INSERT INTO users (id, primary_wallet, is_admin, created_at, last_login_at) VALUES ('usr_a', ?, 1, 1, 1)").run(wallet);
  db.db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_a', 'usr_a', ?, 1, ?, 1)").run(wallet, Date.now() + 864e5);
  const gate = async (vars) => { const r = await requirePermission(new Request("https://defiscoring.com/api/admin/users", { headers: { cookie: "ds_session=" + signSessionToken("ses_a", KEY) } }), { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...vars }, "users.read"); return r instanceof Response ? r.status : "allowed"; };
  for (const v of ["role", " ", "Legacy", false, 0]) check(`the admin gate refuses with AUTHZ_MODE ${JSON.stringify(v)}`, await gate({ AUTHZ_MODE: v }) === 403, await gate({ AUTHZ_MODE: v }));
  check("the admin gate reads a missing or empty AUTHZ_MODE as legacy", await gate({}) === "allowed" && await gate({ AUTHZ_MODE: "" }) === "allowed", [await gate({}), await gate({ AUTHZ_MODE: "" })]);
}

/* ---------- STEP_UP_ENFORCE ---------- */
const stepped = actions.filter((a) => STEP_UP_POLICY[a].required);
for (const v of ["role", "Roles", "roles;routing", "true", "roles,modle", ",", " , ", " ", false, 0]) {
  check(`STEP_UP_ENFORCE ${JSON.stringify(v)}: a name that is no class enforces every class`, stepped.every((a) => isEnforced({ STEP_UP_ENFORCE: v }, a)));
}
check("unset enforces nothing; a class enforces only itself; spaces and empty parts beside it are ignored", stepped.every((a) => !isEnforced({}, a) && !isEnforced({ STEP_UP_ENFORCE: "" }, a))
  && STEP_UP_CLASSES.every((c) => stepped.every((a) => isEnforced({ STEP_UP_ENFORCE: ` ${c} ,` }, a) === (STEP_UP_POLICY[a].class === c))));
check("a routine action is never enforced", actions.filter((a) => !STEP_UP_POLICY[a].required).every((a) => !isEnforced({ STEP_UP_ENFORCE: "all" }, a) && !isEnforced({ STEP_UP_ENFORCE: "typo" }, a)));

/* ---------- the checker ---------- */
const of = (vars, name) => checkSecurityConfig(vars).settings.find((s) => s.name === name);
const none = checkSecurityConfig({});
check("nothing set: usable, all five are reported unset with what happens meanwhile", none.ok && none.settings.length === 5 && none.settings.every((s) => s.state === "unset" && s.effect && /^#\d+$/.test(s.issue)), none);
const FULL = { AUTHZ_MODE: "roles", STEP_UP_ENFORCE: "roles,routing", STEP_UP_FRESHNESS_MS: "60000", PASSKEY_RP_ID: "example.com", ALLOWED_ORIGINS: "https://www.example.com", IDENTITY_LINK_MODE: "enforce", IDENTITY_LINK_OPTION: "passkey", IDENTITY_LINK_LIFETIME_MS: "86400000", REPORT_RETENTION_DAYS: "30" };
check("a complete set of usable values passes", checkSecurityConfig(FULL).ok, checkSecurityConfig(FULL));
const BAD = {
  AUTHZ_MODE: ["role", "Roles", " roles", " ", false],
  STEP_UP_ENFORCE: ["role", "roles,typo", ",", " "],
  PASSKEY_RP_ID: ["https://example.com", "example.com:443", "example.com/", "*.example.com", "Example.com", "localhost", "192.0.2.1", "other.example", "site.pages.dev", "ample.com"],
  IDENTITY_LINK_LIFETIME_MS: ["0", "-1", "1.5", "90 days", "90", "3600", "Infinity"],
  REPORT_RETENTION_DAYS: ["0", "-1", "forever", "1.5", "10000", "007"],
};
for (const [name, values] of Object.entries(BAD)) for (const v of values) {
  const r = checkSecurityConfig({ ...FULL, [name]: v });
  check(`${name}=${JSON.stringify(v)} is refused with a reason`, !r.ok && of({ ...FULL, [name]: v }, name).state === "invalid" && !!of({ ...FULL, [name]: v }, name).problem, r);
}
for (const [what, change] of [
  ["confirmation without a time window", { STEP_UP_FRESHNESS_MS: undefined }],
  ["confirmation without a method", { STEP_UP_METHODS: "none" }],
  ["identity required without a lifetime", { IDENTITY_LINK_LIFETIME_MS: undefined }],
  ["passkey required without a host", { PASSKEY_RP_ID: undefined }],
  ["a mistyped identity mode, which the code reads as enforce", { IDENTITY_LINK_MODE: "on" }],
]) { const r = checkSecurityConfig({ ...FULL, ...change }); check(`conflict: ${what}`, !r.ok && r.conflicts.length > 0, r); }

/* ---------- the repository, and the command ---------- */
const config = parseJsonc(fs.readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const envs = environmentsOf(config).map(([n, v]) => [n, checkSecurityConfig(v)]);
check("wrangler.jsonc holds no unusable security setting in any environment", envs.every(([, r]) => r.ok), envs.filter(([, r]) => !r.ok));
const run = (args) => { try { return { code: 0, out: execFileSync(process.execPath, ["scripts/security-config.mjs", ...args], { encoding: "utf8", cwd: new URL("..", import.meta.url), stdio: "pipe" }) }; } catch (e) { return { code: e.status, out: String(e.stdout) }; } };
const file = `${process.env.TMPDIR || "/tmp"}/security-config-${process.pid}.json`;
try {
  fs.writeFileSync(file, JSON.stringify({ AUTHZ_MODE: "role" }));
  const bad = run(["--vars", file]);
  check("the command exits 1 and names the setting", bad.code === 1 && /invalid AUTHZ_MODE \(#239\): must be exactly one of legacy, dual, roles/.test(bad.out), bad);
} finally { fs.rmSync(file, { force: true }); }
const repo = run([]);
check("on the repository it exits 0 and says that dashboard values are not covered", repo.code === 0 && /dashboard/.test(repo.out) && Object.keys(SETTINGS).every((n) => repo.out.includes(n)), repo);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
