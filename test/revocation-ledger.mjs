// Revocation ledger in R2 (#531, #751; owner decision 2026-12-16).
//
//   node test/revocation-ledger.mjs
//
// Offline, synthetic. worker/lib/revocation-ledger.js against the replay
// suite's in-memory R2 fake (test/lib/replay.mjs, which honours the
// create-only condition), and the restore rehearsal's R2 form
// (scripts/restore-rehearsal.mjs rehearseWithRevocationLedger).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import * as L from "../worker/lib/revocation-ledger.js";
import { R2Bucket } from "./lib/replay.mjs";
import { manifestOf, exportManifest, rehearseWithRevocationLedger, seedRevocationBucket, revocationEntriesFromFixture, CHECKS } from "../scripts/restore-rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const NOW = Date.parse("2026-12-16T00:00:00Z");
const entry = (over = {}) => ({ kind: "api_key", id: "key-2", user_id: "acct-3", revoked_at: "2026-12-04T00:00:00Z", reason_code: "api_key_revoked", actor_role: "user", ...over });
const text = async (b, k) => (await (await b.get(k)).text());

// ---- append-only, content-addressed ----
{
  const b = new R2Bucket();
  const e = entry();
  const r = await L.appendRevocation(b, e, { now: NOW });
  const hex = sha(L.canonicalEntry(e));
  check("an entry is stored under revocations/<15-digit revoked_at ms>-<sha256 of canonical JSON>.json",
    r.state === "stored" && r.key === `revocations/${String(Date.parse(e.revoked_at)).padStart(15, "0")}-${hex}.json`, r);
  check("the stored bytes are the canonical JSON, whose sha256 is the key's hash", (await text(b, r.key)) === L.canonicalEntry(e) && sha(await text(b, r.key)) === hex);
  const shuffled = Object.fromEntries(Object.entries(e).reverse());
  const again = await L.appendRevocation(b, shuffled, { now: NOW });
  check("the same entry with fields in another order maps to the same key (content addressing)", again.key === r.key);
  check("a second write to the same key is refused: state exists, same_content true, no second put",
    again.state === "exists" && again.same_content === true && b.ops.put === 1, { again, puts: b.ops.put });
  const other = await L.appendRevocation(b, entry({ id: "key-9" }), { now: NOW });
  check("a different entry gets a different key", other.state === "stored" && other.key !== r.key);
  // Bytes that are not this entry already sit at its key: never overwritten.
  b.objects.get(r.key).bytes = new TextEncoder().encode('{"foreign":true}');
  const clash = await L.appendRevocation(b, e, { now: NOW });
  check("foreign bytes at the key → exists with same_content false, and the bytes are not overwritten",
    clash.state === "exists" && clash.same_content === false && (await text(b, r.key)) === '{"foreign":true}', clash);
  // A concurrent writer between head and put: the create-only put returns null.
  const raced = new R2Bucket();
  await L.appendRevocation(raced, e, { now: NOW });
  const blind = { head: async () => null, get: (k) => raced.get(k), put: (...a) => raced.put(...a), list: (o) => raced.list(o) };
  const lost = await L.appendRevocation(blind, e, { now: NOW });
  check("a lost race (head saw nothing, the create-only put returned null) → exists, not stored twice",
    lost.state === "exists" && lost.same_content === true && raced.objects.size === 1, lost);
  const src = fs.readFileSync(path.join(root, "worker/lib/revocation-ledger.js"), "utf8");
  check("every put is create-only (onlyIf etagDoesNotMatch \"*\")", (src.match(/\.put\(/g) || []).length === 1 && /onlyIf: \{ etagDoesNotMatch: "\*" \}/.test(src));
  check("the module exports no update, delete or overwrite function",
    !Object.keys(L).some((k) => /update|delete|remove|overwrite|replace|expire/i.test(k)) && !/\.delete\(/.test(src), Object.keys(L));
}

// ---- no secrets, no personal data ----
{
  const b = new R2Bucket();
  const cases = [
    ["an email in user_id", entry({ user_id: "someone@example.test" }), "email_refused"],
    ["a raw session id (not a digest)", entry({ kind: "session", id: "01JFSYNTHETICSESSION0000" }), "id_not_digest"],
    ["a raw identity subject (not a digest)", entry({ kind: "identity_link", id: "email:synthetic-sub-3" }), "id_not_digest"],
    ["an extra token field", { ...entry(), token: "synthetic" }, "field_not_allowed:token"],
    ["an extra email field", { ...entry(), email: "x" }, "field_not_allowed:email"],
    ["a raw API key as the id", entry({ id: "dfs_live_0123456789abcdef0123456789abcdef01234567" }), "credential_refused"],
    ["a JWT as the id", entry({ id: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJlc3ludGg" }), "credential_refused"],
    ["a missing field", (({ actor_role, ...x }) => x)(entry()), "field_missing:actor_role"],
    ["an unknown kind", entry({ kind: "password" }), "kind_unknown"],
    ["a revocation time in the future", entry({ revoked_at: "2027-01-01T00:00:00Z" }), "revoked_at_in_future"],
    ["a non-ISO revocation time", entry({ revoked_at: "4 Dec 2026" }), "revoked_at_invalid"],
  ];
  for (const [name, e, reason] of cases) {
    const r = await L.appendRevocation(b, e, { now: NOW });
    check(`refused: ${name} (${reason})`, r.state === "rejected" && r.reasons.includes(reason), r);
  }
  check("…and nothing was written for any refused entry", b.objects.size === 0 && b.ops.put === 0);
  const rej = await L.appendRevocation(b, entry({ user_id: "someone@example.test" }), { now: NOW });
  check("a refusal names codes and fields, never the refused value", !JSON.stringify(rej).includes("example.test"));
  const d = await L.revocationId("session", "01JFSYNTHETICSESSION0000");
  check("revocationId stores sessions and identities as sha256 digests and leaves api keys and wallets as they are",
    d === "sha256:" + sha("01JFSYNTHETICSESSION0000") && (await L.revocationId("api_key", "key-2")) === "key-2"
      && (await L.revocationId("identity_link", "email:s")) === "sha256:" + sha("email:s"));
}

// ---- a write failure is surfaced ----
{
  const b = new R2Bucket();
  const failing = { head: (k) => b.head(k), get: (k) => b.get(k), list: (o) => b.list(o), put: async () => { throw new Error("injected R2 write failure"); } };
  const r = await L.appendRevocation(failing, entry(), { now: NOW });
  check("a bucket write failure returns write_failed with bucket_write_failed (never reported as stored)",
    r.state === "write_failed" && r.reason === "bucket_write_failed" && /injected/.test(r.error), r);
  check("…and nothing is listed afterwards", (await L.listRevocationsSince(b, 0)).entries.length === 0);
  const headFails = { ...failing, head: async () => { throw new Error("injected head failure"); } };
  check("a head failure is a write failure too", (await L.appendRevocation(headFails, entry(), { now: NOW })).state === "write_failed");
}

// ---- order, restore point, verification ----
{
  const b = new R2Bucket();
  const times = ["2026-12-05T00:00:00Z", "2026-11-20T00:00:00Z", "2026-12-01T00:00:00Z", "2026-12-03T12:00:00.500Z", "2026-12-02T00:00:00Z"];
  for (const [i, t] of times.entries()) await L.appendRevocation(b, entry({ id: `key-${i}`, revoked_at: t }), { now: NOW });
  const rp = Date.parse("2026-12-01T00:00:00Z");
  const r = await L.listRevocationsSince(b, rp);
  check("entries come back in revocation-time order", r.ok && JSON.stringify(r.entries.map((e) => e.revoked_at)) === JSON.stringify(times.filter((t) => Date.parse(t) >= rp).sort()), r.entries.map((e) => e.revoked_at));
  check("entries before the restore point are left out; one exactly at it is included", r.entries.length === 4 && r.entries[0].revoked_at === "2026-12-01T00:00:00Z");
  const many = new R2Bucket();
  for (let i = 0; i < 5; i++) await L.appendRevocation(many, entry({ id: `key-${i}`, revoked_at: `2026-12-0${i + 1}T00:00:00Z` }), { now: NOW });
  const paged = { get: (k) => many.get(k), list: (o) => many.list({ ...o, limit: 2 }) };
  check("a paginated listing is read to the end", (await L.listRevocationsSince(paged, 0)).entries.length === 5);

  // Tampering: altered bytes, missing object, unreadable object, bad key,
  // a well-hashed but invalid entry, a key whose time is not the entry's.
  const t = new R2Bucket();
  const keys = [];
  for (let i = 0; i < 3; i++) keys.push((await L.appendRevocation(t, entry({ id: `key-${i}`, revoked_at: `2026-12-0${i + 2}T00:00:00Z` }), { now: NOW })).key);
  t.objects.get(keys[1]).bytes = new TextEncoder().encode(L.canonicalEntry(entry({ id: "key-x", revoked_at: "2026-12-03T00:00:00Z" })));
  const v = await L.listRevocationsSince(t, 0);
  check("an altered object is reported as hash_mismatch and not returned as an entry",
    !v.ok && v.problems.length === 1 && v.problems[0].reason === "hash_mismatch" && v.problems[0].key === keys[1]
      && v.entries.length === 2 && !v.entries.some((e) => e.id === "key-x"), v);
  check("a problem names the key and a reason, never the object's content", !JSON.stringify(v.problems).includes("key-x"));
  const gone = { list: (o) => t.list(o), get: async (k) => (k === keys[0] ? null : t.get(k)) };
  check("an object listed but gone → object_missing", (await L.listRevocationsSince(gone, 0)).problems.some((p) => p.reason === "object_missing" && p.key === keys[0]));
  const unreadable = { list: (o) => t.list(o), get: async (k) => { if (k === keys[2]) throw new Error("injected read failure"); return t.get(k); } };
  check("an object that cannot be read → read_failed", (await L.listRevocationsSince(unreadable, 0)).problems.some((p) => p.reason === "read_failed" && p.key === keys[2]));
  check("a listing failure → list_failed, no entries", JSON.stringify(await L.listRevocationsSince({ list: async () => { throw new Error("x"); } }, 0)) === JSON.stringify({ ok: false, entries: [], problems: [{ reason: "list_failed" }] }));
  const odd = new R2Bucket();
  await odd.put("revocations/not-a-ledger-key.json", "{}");
  const badBody = '{"kind":"api_key","id":"key-1","user_id":"someone@example.test","revoked_at":"2026-12-04T00:00:00Z","reason_code":"x","actor_role":"user"}';
  await odd.put(L.revocationKey(Date.parse("2026-12-04T00:00:00Z"), sha(badBody)), badBody);
  const shifted = L.canonicalEntry(entry());
  await odd.put(L.revocationKey(Date.parse("2026-12-09T00:00:00Z"), sha(shifted)), shifted);
  const o = await L.listRevocationsSince(odd, 0);
  check("a malformed key, a well-hashed invalid entry and a key whose time is not the entry's are each reported",
    JSON.stringify(o.problems.map((p) => p.reason).sort()) === JSON.stringify(["entry_invalid", "key_malformed", "key_time_mismatch"]) && o.entries.length === 0, o.problems);
}

// ---- re-apply in D1 (production-shaped tables, migrations 0006/0013/0015) ----
{
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, revoked_at INTEGER);
    CREATE TABLE wallet_connections (user_id TEXT NOT NULL, wallet_address TEXT NOT NULL, PRIMARY KEY (user_id, wallet_address));
    CREATE TABLE account_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (provider, subject));
    INSERT INTO sessions VALUES ('sess-a', 'u1', 1), ('sess-b', 'u1', 1), ('sess-c', 'u2', 1);
    INSERT INTO api_keys VALUES ('k1', 'u1', NULL), ('k2', 'u2', NULL), ('k3', 'u2', 1700000000000);
    INSERT INTO wallet_connections VALUES ('u1', '0xsynthetic-mixed'), ('u1', '0xsynthetic-keep');
    INSERT INTO account_identities VALUES ('siwe', 'sub-1', 'u1'), ('email', 'sub-2', 'u2');`);
  const d1 = {
    prepare(sql) {
      const st = db.prepare(sql);
      const bound = (a) => ({ all: async () => ({ results: st.all(...a) }), run: async () => ({ meta: { changes: Number(st.run(...a).changes) } }) });
      return { bind: (...a) => bound(a) };
    },
  };
  const at = "2026-12-04T00:00:00Z";
  const es = [
    { kind: "session", id: await L.revocationId("session", "sess-a"), user_id: "u1", revoked_at: at, reason_code: "logout", actor_role: "user" },
    { kind: "api_key", id: "k2", user_id: "u2", revoked_at: at, reason_code: "api_key_revoked", actor_role: "user" },
    { kind: "api_key", id: "k3", user_id: "u2", revoked_at: at, reason_code: "api_key_revoked", actor_role: "user" },
    { kind: "wallet_link", id: "0xSYNTHETIC-MIXED", user_id: "u1", revoked_at: at, reason_code: "wallet_unlinked", actor_role: "user" },
    { kind: "identity_link", id: await L.revocationId("identity_link", "email:sub-2"), user_id: "u2", revoked_at: at, reason_code: "identity_unlinked", actor_role: "admin" },
    { kind: "session", id: await L.revocationId("session", "sess-a"), user_id: "u2", revoked_at: at, reason_code: "logout", actor_role: "user" },
  ];
  const first = await L.reapplyAfterRestore(d1, es);
  check("first re-apply: 4 revoked, 1 already revoked (k3), 1 absent (a session id under another user is not matched)",
    first.revoked === 4 && first.already_revoked === 1 && first.absent === 1, first);
  const state = () => JSON.stringify({
    s: db.prepare("SELECT id FROM sessions ORDER BY id").all().map((r) => r.id),
    k: db.prepare("SELECT id, revoked_at FROM api_keys ORDER BY id").all().map((r) => [r.id, r.revoked_at]),
    w: db.prepare("SELECT wallet_address FROM wallet_connections ORDER BY 1").all().map((r) => r.wallet_address),
    i: db.prepare("SELECT provider, subject FROM account_identities ORDER BY 1").all().map((r) => `${r.provider}:${r.subject}`),
  });
  const after = state();
  check("the session and identity are deleted, the key gets revoked_at in ms, the wallet link (case-insensitive) is deleted; nothing else is touched",
    after === JSON.stringify({ s: ["sess-b", "sess-c"], k: [["k1", null], ["k2", Date.parse(at)], ["k3", 1700000000000]], w: ["0xsynthetic-keep"], i: ["siwe:sub-1"] }), after);
  const second = await L.reapplyAfterRestore(d1, es);
  check("second re-apply is idempotent: nothing revoked, the database unchanged", second.revoked === 0 && state() === after, second);
  let threw = false;
  try { await L.reapplyAfterRestore(d1, [{ ...es[0], id: "sess-a" }]); } catch { threw = true; }
  check("re-apply refuses an unverified, invalid entry", threw);
  let refusedTable = false;
  try { await L.reapplyAfterRestore(d1, [], { tables: { ...L.PRODUCTION_TABLES, api_key: { ...L.PRODUCTION_TABLES.api_key, table: "price_observations" } } }); } catch { refusedTable = true; }
  check("re-apply refuses a table map that points at an observations table", refusedTable);
}

// ---- the restore rehearsal's R2 form ----
{
  const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/fixture.json"), "utf8"));
  const manifest = manifestOf(fixture);
  const run = (bucket, fx = fixture) => rehearseWithRevocationLedger({ fixture: fx, manifest, exportManifest: exportManifest(fx), bucket });
  const entries = await revocationEntriesFromFixture(fixture);
  check("the fixture's four revocations become R2 entries with no raw session id or identity subject",
    entries.length === 4 && JSON.stringify(entries.map((e) => e.kind)) === JSON.stringify(["session", "api_key", "wallet_link", "identity_link"])
      && !JSON.stringify(entries).includes("sess-1") && !JSON.stringify(entries).includes("synthetic-sub-3"), entries);

  const empty = await run(new R2Bucket());
  check("negative control: a restore without the R2 ledger leaves the revoked session, key, wallet link and identity alive",
    empty.status === "failed" && empty.failed.includes("credential_rerevoked") && empty.failed.includes("link_rerevoked")
      && JSON.stringify(empty.checks.find((c) => c.name === "credential_rerevoked").detail.active.sort()) === JSON.stringify(["key-2", "sess-1"])
      && empty.checks.find((c) => c.name === "link_rerevoked").detail.wallet_links_active.includes("acct-1/0xsynthetic-b")
      && empty.checks.find((c) => c.name === "link_rerevoked").detail.identities_linked.includes("email/synthetic-sub-3"), empty.checks);

  const b = new R2Bucket();
  const seeded = await seedRevocationBucket(b, fixture);
  check("the fixture's revocations are appended to R2 (four objects, create-only)", seeded.every((r) => r.state === "stored") && b.objects.size === 4, seeded);
  const full = await run(b);
  check("with the R2 ledger every revocation is re-applied and the rehearsal passes, with every check run plus revocation_ledger_verified",
    full.status === "passed" && full.checks.length === CHECKS.length + 1 && full.revocations.revoked === 4 && full.revocations.problems === 0, full);
  const again = await run(b);
  check("the rehearsal from the same R2 ledger is repeatable (same checks, same counts)",
    JSON.stringify(again.checks) === JSON.stringify(full.checks) && JSON.stringify(again.revocations) === JSON.stringify(full.revocations));
  check("seeding twice is refused per key (exists) and adds no object", (await seedRevocationBucket(b, fixture)).every((r) => r.state === "exists" && r.same_content) && b.objects.size === 4);

  const t = new R2Bucket();
  await seedRevocationBucket(t, fixture);
  const sessionKey = [...t.objects.keys()].find((k) => /"kind":"session"/.test(new TextDecoder().decode(t.objects.get(k).bytes)));
  t.objects.get(sessionKey).bytes = new TextEncoder().encode(new TextDecoder().decode(t.objects.get(sessionKey).bytes).replace('"actor_role":"user"', '"actor_role":"admin"'));
  const tampered = await run(t);
  check("a tampered R2 object fails revocation_ledger_verified (naming the key) and is not applied, so the session stays flagged",
    tampered.status === "failed" && tampered.failed.includes("revocation_ledger_verified") && tampered.failed.includes("credential_rerevoked")
      && tampered.checks.find((c) => c.name === "revocation_ledger_verified").detail.problems[0].key === sessionKey, tampered.failed);

  const partial = new R2Bucket();
  for (const e of entries.filter((x) => x.kind !== "wallet_link")) await L.appendRevocation(partial, e, { now: NOW });
  const p = await run(partial);
  check("a ledger missing one revocation fails link_rerevoked for that link only", p.status === "failed" && JSON.stringify(p.failed) === JSON.stringify(["link_rerevoked"]), p.failed);

  check("production is still refused in the R2 form", (await rehearseWithRevocationLedger({ fixture, manifest, exportManifest: exportManifest(fixture), bucket: b, target: "production" })).reason === "production_target");
  check("the R2 form without a bucket is refused (revocation_ledger_missing)", (await rehearseWithRevocationLedger({ fixture, manifest, exportManifest: exportManifest(fixture) })).reason === "revocation_ledger_missing");
  const cli = spawnSync(process.execPath, ["--no-warnings", path.join(root, "scripts/restore-rehearsal.mjs"), "--revocations", "r2"], { encoding: "utf8" });
  check("the CLI rehearses the R2 form offline and passes (--revocations r2)", cli.status === 0 && /"passed"/.test(cli.stdout) && /"revocation_ledger_verified"/.test(cli.stdout), cli.stdout.slice(-400));
}

// ---- the recovery document ----
{
  const doc = fs.readFileSync(path.join(root, "docs/architecture/recovery.md"), "utf8");
  check("docs/architecture/recovery.md records the decision, the key layout and that the R2 binding is owner-provisioned",
    /Revocation ledger in R2/.test(doc) && /2026-12-16/.test(doc) && /revocations\/<15-digit/.test(doc) && /owner-provisioned/.test(doc));
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
