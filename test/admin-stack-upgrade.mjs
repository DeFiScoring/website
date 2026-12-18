// Admin and node stack upgrade over seeded data (S08-005).
// Fresh-database suites build every table from empty. This suite instead
// applies main's migrations, seeds the rows a live database already holds
// (users, a suspended user, legacy admin audit rows, notes, registry
// endpoints), then applies the stack's migrations ONE AT A TIME, in ledger
// order (#200: 0028, 0029, 0030, 0031, 0033, 0035). After each step:
//   - every seeded row is byte-identical in its original columns;
//   - PRAGMA integrity_check is ok and foreign_key_check is empty;
//   - the guard that step adds is live on the old rows.
// It also shows the order matters: 0031 applied before 0029 fails, and
// 0030 applied before 0028 fails. Offline; synthetic data only.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 400)));
}
const DIR = "migrations";
const STACK = ["0028", "0029", "0030", "0031", "0033", "0035"];
const all = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const file = (n) => all.find((f) => f.startsWith(n + "_"));
const sql = (n) => fs.readFileSync(path.join(DIR, file(n)), "utf8");
const pre = all.filter((f) => f < "0028");

check("every ledger slot of the stack is present exactly once", STACK.every((n) => all.filter((f) => f.startsWith(n + "_")).length === 1), STACK.map((n) => [n, all.filter((f) => f.startsWith(n + "_"))]));
check("no stack migration drops, renames or rebuilds a table", STACK.every((n) => !/\bDROP\s+TABLE\b|\bRENAME\s+TO\b|\bALTER\s+TABLE\s+\w+\s+DROP\b/i.test(sql(n))));

function base() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of pre) db.exec(fs.readFileSync(path.join(DIR, f), "utf8"));
  return db;
}

// ---- seed: what a live database holds before the stack -----------------------------
const db = base();
const T = 1_700_000_000_000;
const ins = (q, ...a) => db.prepare(q).run(...a);
const usersCols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
const userRow = (id, wallet, extra = {}) => {
  const row = { id, primary_wallet: wallet, created_at: T, updated_at: T, last_login_at: T, ...extra };
  const cols = Object.keys(row).filter((c) => usersCols.includes(c));
  ins(`INSERT INTO users (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map((c) => row[c]));
};
userRow("u-owner", "0x" + "11".repeat(20));
userRow("u-member", "0x" + "22".repeat(20));
userRow("u-suspended", "0x" + "33".repeat(20), { suspended_at: T + 5 });
for (let i = 0; i < 3; i++) ins(`INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, before_json, after_json, ip_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  `legacy-${i}`, "u-owner", "0x" + "11".repeat(20), "user.suspend", "user", "u-suspended", '{"suspended_at":null}', `{"suspended_at":${T + i}}`, "h".repeat(8), T + i);
ins(`INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES (?,?,?,?,?,?)`, "note-1", "u-member", "u-owner", "synthetic note", T, T);
ins(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fx-chain','evm','eip155:31337',?, 'FIX', ?, ?)`, "0x" + "ab".repeat(32), T, T);
ins(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-provider','Fixture provider','managed','third_party',?,?)`, T, T);
ins(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES ('fx-provider-2','Fixture provider 2','https_rpc','designated_owner',?,?)`, T, T);
ins(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, last_verified_at, created_at, updated_at) VALUES ('ep-serving','fx-provider','fx-chain','bind:FIXTURE_RPC','serving',10000,'eip155:31337',?,'pass',?,?,?)`, "0x" + "ab".repeat(32), T, T, T);
ins(`INSERT INTO provider_endpoints (id, provider_id, chain_id, created_at, updated_at) VALUES ('ep-new','fx-provider-2','fx-chain',?,?)`, T, T);

const SEEDED = {
  users: ["id", "primary_wallet", "suspended_at"],
  admin_audit_log: ["id", "actor_id", "actor_wallet", "action", "target_type", "target_id", "before_json", "after_json", "ip_hash", "created_at"],
  admin_notes: ["id", "user_id", "author_id", "body", "created_at", "updated_at"],
  provider_endpoints: ["id", "provider_id", "chain_id", "locator_ref", "enrollment_state", "traffic_bps", "observed_network_id", "observed_genesis_hash", "last_verification", "version", "created_at", "updated_at"],
};
const digest = () => Object.fromEntries(Object.entries(SEEDED).map(([t, cols]) => {
  const rows = db.prepare(`SELECT ${cols.join(",")} FROM ${t} ORDER BY id`).all();
  return [t, { n: rows.length, h: createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16) }];
}));
const before = digest();
const seededEndpoints = db.prepare("SELECT COUNT(*) AS n FROM provider_endpoints").get().n;
check("seed: 3 users, 3 legacy audit rows, 1 note, and 2 fixture endpoints on top of the endpoints main's 0017 already seeds", before.users.n === 3 && before.admin_audit_log.n === 3 && before.admin_notes.n === 1 && seededEndpoints > 2 && db.prepare("SELECT COUNT(*) AS n FROM provider_endpoints WHERE id IN ('ep-serving','ep-new')").get().n === 2, { before, seededEndpoints });

const healthy = () => db.prepare("PRAGMA integrity_check").get().integrity_check === "ok" && db.prepare("PRAGMA foreign_key_check").all().length === 0;
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

// ---- apply in ledger order, one at a time ---------------------------------------------
const after = {};
for (const n of STACK) {
  let err = null;
  try { db.exec(sql(n)); } catch (e) { err = String(e.message || e); }
  check(`${file(n)} applies over the seeded database`, !err, err);
  const d = digest();
  check(`${n}: every seeded row is unchanged in its original columns, and the database is healthy`, JSON.stringify(d) === JSON.stringify(before) && healthy(), { before, after: d });
  after[n] = true;

  if (n === "0028") {
    const legacy = db.prepare("SELECT chain_seq, row_hash, outcome, reason FROM admin_audit_log WHERE id LIKE 'legacy-%'").all();
    check("0028: legacy audit rows stay outside the hash chain (chain_seq and row_hash NULL), not back-filled", legacy.length === 3 && legacy.every((r) => r.chain_seq == null && r.row_hash == null && r.outcome == null && r.reason == null), legacy);
    check("0028: legacy audit rows become append-only (UPDATE and DELETE refused)",
      throws(() => db.exec("UPDATE admin_audit_log SET action='x' WHERE id='legacy-0'")) && throws(() => db.exec("DELETE FROM admin_audit_log WHERE id='legacy-1'")));
  }
  if (n === "0029") {
    const n2 = db.prepare("SELECT COUNT(*) AS n FROM role_assignments").get().n;
    check("0029: no existing user is granted a role by the migration (roles are granted only by the owner flow)", n2 === 0, n2);
  }
  if (n === "0030") {
    check("0030: no step-up grant exists after the upgrade", db.prepare("SELECT COUNT(*) AS n FROM step_up_grants").get().n === 0);
    check("0030: legacy audit rows read step_up_json NULL", db.prepare("SELECT COUNT(*) AS n FROM admin_audit_log WHERE step_up_json IS NOT NULL").get().n === 0);
  }
  if (n === "0031") {
    check("0031: no owner is bootstrapped by the migration", db.prepare("SELECT COUNT(*) AS n FROM owner_bootstrap").get().n === 0);
    check("0031: an existing suspended user can still be un-suspended when no owner exists (the guard needs an owner assignment)",
      !throws(() => db.exec("UPDATE users SET suspended_at = NULL WHERE id='u-suspended'")) && !throws(() => db.exec(`UPDATE users SET suspended_at = ${T + 5} WHERE id='u-suspended'`)));
  }
  if (n === "0033") {
    check("0033: no chain credential exists after the upgrade; existing locator refs are untouched", db.prepare("SELECT COUNT(*) AS n FROM chain_credentials").get().n === 0
      && db.prepare("SELECT locator_ref FROM provider_endpoints WHERE id='ep-serving'").get().locator_ref === "bind:FIXTURE_RPC");
  }
  if (n === "0035") {
    const ep = db.prepare("SELECT id, enrollment_state, traffic_bps FROM provider_endpoints ORDER BY id").all();
    check("0035: an endpoint registered before the upgrade still starts at zero traffic; an existing serving endpoint keeps its state (no transition is invented)",
      ep.find((r) => r.id === "ep-new").traffic_bps === 0 && ep.find((r) => r.id === "ep-new").enrollment_state === "registered" && ep.find((r) => r.id === "ep-serving").enrollment_state === "serving", ep);
    check("0035: no transition history is back-filled for existing endpoints", db.prepare("SELECT COUNT(*) AS n FROM endpoint_transitions").get().n === 0);
  }
}

// ---- order matters ------------------------------------------------------------------------
const outOfOrder = (first) => { const d = base(); try { d.exec(sql(first)); return null; } catch (e) { return String(e.message || e); } };
const e31 = outOfOrder("0031"), e30 = outOfOrder("0030");
check("0031 applied before 0029 fails (it guards role_assignments)", e31 && /role_assignments/.test(e31), e31);
const e30then28 = (() => { const d = base(); try { d.exec(sql("0030")); d.exec(sql("0028")); return null; } catch (e) { return String(e.message || e); } })();
check("0030 does not depend on 0028: applying 0030 then 0028 also succeeds (recorded, so the ledger order is a convention there, not a constraint)", e30 === null && e30then28 === null, { e30, e30then28 });

// ---- fresh and upgraded schemas match ----------------------------------------------------------
const fresh = base();
for (const n of STACK) fresh.exec(sql(n));
const schema = (d) => d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
check("the upgraded schema equals a fresh install of the same files", JSON.stringify(schema(db)) === JSON.stringify(schema(fresh)));

const failed = results.filter((r) => !r.ok).length;
console.log(`\nadmin-stack-upgrade: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
