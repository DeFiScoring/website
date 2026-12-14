// A populated upgrade exercises D1's always-on cascading foreign keys.
// The regular test harness only migrates an empty database.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { suiteResult } from "./lib/suite-result.mjs";

const migrations = new URL("../migrations/", import.meta.url);
const upgrade = "0015_account_identities.sql";
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
for (const name of readdirSync(migrations).sort()) {
  if (name.endsWith(".sql") && name < upgrade) {
    db.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
}

db.exec(`
  INSERT INTO users VALUES ('u','0x123','contact@example.test','Legacy',1,101,102,103);
  INSERT INTO users VALUES ('v','0x456',NULL,NULL,0,201,202,NULL);
  INSERT INTO wallet_connections VALUES ('u','0x123','Hardware','sig1','hash1',1,1,2,'cold');
  INSERT INTO wallet_connections VALUES ('u','0xabc',NULL,'sig2','hash2',0,3,4,NULL);
  INSERT INTO sessions VALUES ('s','u','0x123',5,6,7,'ua-hash');
  INSERT INTO subscriptions VALUES ('u','pro','customer','sub','trialing',12,1,'{}',5,6);
  INSERT INTO tier_quotas VALUES ('u','scans',5,100,200);
  INSERT INTO alert_rules (id,user_id,wallet_address,kind,params_json,created_at,updated_at)
    VALUES ('r','u','0x123','price','{}',1,2);
  INSERT INTO alert_channels VALUES ('c','u','webhook','https://example.test','ops',1,NULL,9,10,'signed');
  INSERT INTO alert_deliveries VALUES ('d','r','c','u',11,'sent','{}',NULL,12);
  INSERT INTO alert_deliveries VALUES ('e','r',NULL,'u',13,'suppressed','{}','no channel',NULL);
  INSERT INTO watched_wallets VALUES ('w','u','0xwatched','Treasury',11);
  INSERT INTO api_keys VALUES ('k','u','consumer','ds_','digest',12,13,NULL);
  INSERT INTO api_key_usage VALUES ('k','2026-12-10',123);
  INSERT INTO admin_notes VALUES ('n','u','v','review',7,8);
  INSERT INTO admin_audit_log VALUES ('a','v','0x456','review','user','u',NULL,'{}',NULL,8);
`);

const rows = (sql) => db.prepare(sql).all();
const originalTables = rows("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
  .map(({name}) => name);
function snapshot() {
  return Object.fromEntries(originalTables.map((table) => [table, rows(`SELECT * FROM "${table}" ORDER BY rowid`)]));
}
const initial = snapshot();
const indexes = rows("SELECT name, tbl_name FROM sqlite_schema WHERE type='index' ORDER BY name");
const sql = readFileSync(new URL(upgrade, migrations), "utf8");
db.exec("INSERT INTO wallet_connections VALUES ('v','0xABC',NULL,'conflict','conflict',0,5,6,NULL)");
db.exec("BEGIN");
assert.throws(() => db.exec(sql), /UNIQUE/);
db.exec("ROLLBACK");
assert.equal(rows("SELECT * FROM wallet_connections WHERE user_id='v'").length, 1);
db.exec("DELETE FROM wallet_connections WHERE user_id='v'");
assert.deepEqual(snapshot(), initial);

db.exec("BEGIN");
db.exec(sql);
db.exec("COMMIT");

assert.deepEqual(snapshot(), initial);
for (const {name, tbl_name} of indexes) {
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=? AND tbl_name=?")
    .get(name, tbl_name), `missing index ${name}`);
}
assert.deepEqual(rows("PRAGMA foreign_key_check"), []);
assert.deepEqual(rows("SELECT name FROM sqlite_schema WHERE name LIKE 'm0015_%'"), []);
assert.deepEqual(rows("SELECT * FROM account_identities"), []);
assert.throws(() => db.exec("INSERT INTO wallet_connections VALUES ('v','0xABC',NULL,'sig','hash',0,1,1,NULL)"), /UNIQUE/);

db.exec(`
  INSERT INTO users (id,created_at,last_login_at) VALUES ('email',1,1), ('google',1,1);
  INSERT INTO sessions (id,user_id,created_at,expires_at,last_seen_at) VALUES ('s2','email',1,2,1);
  INSERT INTO account_identities VALUES ('email','reader@example.test','email');
  INSERT INTO account_identities VALUES ('google','reader@example.test','google');
`);
assert.throws(() => db.exec("INSERT INTO users (id,primary_wallet,created_at,last_login_at) VALUES ('duplicate','0x123',1,1)"), /UNIQUE/);
assert.throws(() => db.exec("INSERT INTO account_identities VALUES ('email','reader@example.test','google')"), /UNIQUE/);
assert.throws(() => db.exec("INSERT INTO account_identities VALUES ('email','another@example.test','email')"), /UNIQUE/);
assert.throws(() => db.exec("INSERT INTO account_identities VALUES ('email','unknown@example.test','missing')"), /FOREIGN KEY/);
db.exec("DELETE FROM users WHERE id='email'");
assert.deepEqual(rows("SELECT * FROM sessions WHERE id='s2'"), []);
assert.deepEqual(rows("SELECT * FROM account_identities WHERE user_id='email'"), []);
assert.equal(rows("SELECT * FROM account_identities WHERE user_id='google'").length, 1);
db.exec("DELETE FROM users WHERE id='u'");
assert.deepEqual(rows("SELECT * FROM alert_deliveries"), []);
assert.deepEqual(rows("SELECT * FROM api_key_usage"), []);
assert.deepEqual(rows("PRAGMA foreign_key_check"), []);
db.close();
console.log("PASS populated account migration, walletless sessions, identity uniqueness and cascades");
suiteResult(1);
