#!/usr/bin/env node
/* The local workspace, the log heads kept outside it, and the register
 * commands (INT-019 #1087, INT-020 #1088, INT-021 #1089, INT-022 #1090,
 * INT-025 #1093). Synthetic exports from test/fixtures/intel-register, files
 * in a temporary directory, no network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openWorkspace, MARKER } from "../tools/intel/local/workspace.mjs";
import { openHeads, guardedKnowledge } from "../tools/intel/local/heads.mjs";
import { main, importExport, linkSnapshots } from "../tools/intel/local/register.mjs";
import { rowIdentity } from "../tools/intel/lib/register-crosswalk.mjs";
import { migrationFiles, MIGRATIONS_DIR } from "../tools/intel/lib/d1-schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "test/fixtures/intel-register"), CLI = path.join(ROOT, "tools/intel/local/register.mjs");
const CONTRACT = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/intel/contracts/master-register.v2.json"), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-local-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

let pass = 0, fail = 0, n = 0;
const check = (name, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)}`); };
const code = async (fn) => { try { await fn(); return "none"; } catch (e) { return e.code && e.code !== "ERR_SQLITE_ERROR" ? e.code : e.message; } };
const dir = (name) => path.join(TMP, `${++n}-${name}`);
const now = () => Date.parse("2026-12-20T00:00:00Z");
const run = (...argv) => main(argv, { now });
const fresh = async (...exports) => {
  const w = dir("w"), h = dir("h");
  await run("init", "--workspace", w);
  for (const e of exports) await run("import", "--workspace", w, "--export", path.join(FIX, e));
  return { w, h };
};
const count = (w, table) => { const d = new DatabaseSync(path.join(w, "intel.sqlite")); try { return Number(d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n); } finally { d.close(); } };
/** Changes a stored file the way only its owner can: with the guards taken away. */
const tamper = (w, sql, file = "intel.sqlite") => {
  const d = new DatabaseSync(path.join(w, file));
  d.exec("PRAGMA foreign_keys = OFF");
  for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) d.exec(`DROP TRIGGER ${t.name}`);
  d.exec(sql); d.close();
};

// ── workspace ───────────────────────────────────────────────────────────────
{
  const w = dir("w");
  check("a missing workspace is an error, not an empty system", await code(() => openWorkspace(w)) === "no-workspace" && !fs.existsSync(w));
  const ws = openWorkspace(w, { create: true, now });
  check("every migration is applied", await ws.db.prepare("SELECT COUNT(*) AS n FROM ei_schema_versions").first("n") === migrationFiles().length);
  check("its files are private to their owner", fs.readdirSync(w).every((f) => (fs.statSync(path.join(w, f)).mode & 0o077) === 0) && (fs.statSync(w).mode & 0o077) === 0, fs.readdirSync(w));
  await ws.buckets.evidence.put("k", "v", { customMetadata: { a: "1" } });
  ws.close();
  const again = openWorkspace(w);
  check("content survives closing", await (await again.buckets.evidence.get("k")).text() === "v" && (await again.buckets.evidence.head("k")).customMetadata.a === "1");
  check("a batch is all or nothing", await code(() => again.db.batch([again.db.prepare("INSERT INTO ei_quota_counters (key, n, expires_at) VALUES ('a', 1, 1)"), again.db.prepare("INSERT INTO no_such_table VALUES (1)")])) !== "none"
    && await again.db.prepare("SELECT COUNT(*) AS n FROM ei_quota_counters").first("n") === 0);
  check("more than 100 parameters are refused, as D1 does", await code(() => again.db.prepare("SELECT 1").bind(...Array(101).fill(1))) === "at most 100 parameters");
  check("undefined is refused as a value", /undefined/.test(await code(() => again.db.prepare("SELECT ?").bind(undefined))));
  check("append-only tables stay so", /append-only/.test(await code(() => again.db.prepare("DELETE FROM ei_schema_versions").run())));
  check("a put with a wrong checksum is refused", /checksum/.test(await code(() => again.buckets.evidence.put("x", "y", { sha256: "0".repeat(64) }))) && await again.buckets.evidence.head("x") === null);
  check("a condition it does not know is refused, not ignored", /not supported/.test(await code(() => again.buckets.evidence.put("x", "y", { onlyIf: { uploadedBefore: new Date() } }))));
  again.close();

  const repo = dir("repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  check("a workspace inside a git checkout is refused", await code(() => openWorkspace(path.join(repo, "a/b"), { create: true })) === "inside-git" && !fs.existsSync(path.join(repo, "a")));
  const link = dir("link"); fs.symlinkSync(repo, link);
  check("also through a link", await code(() => openWorkspace(path.join(link, "w"), { create: true })) === "inside-git");
  const full = dir("full"); fs.mkdirSync(full); fs.writeFileSync(path.join(full, "x"), "");
  check("a directory with other files is not taken over", await code(() => openWorkspace(full, { create: true })) === "not-empty");
  const odd = dir("odd"); fs.mkdirSync(odd); fs.writeFileSync(path.join(odd, MARKER), "{}");
  check("an unknown marker is refused", await code(() => openWorkspace(odd)) === "bad-marker");

  // Upgrade: a workspace made with fewer migrations gets the rest.
  const old = dir("old-migrations"); fs.mkdirSync(old);
  for (const f of migrationFiles().slice(0, 3)) fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(old, f));
  const u = dir("u");
  openWorkspace(u, { create: true, migrations: old }).close();
  const up = openWorkspace(u);
  check("an older workspace is upgraded", await up.db.prepare("SELECT MAX(version) AS v FROM ei_schema_versions").first("v") === migrationFiles().length);
  up.close();
  check("a workspace newer than the checkout is refused", await code(() => openWorkspace(u, { migrations: old })) === "schema-newer");
}

// ── heads ───────────────────────────────────────────────────────────────────
{
  const w = dir("w"), h = dir("h"), ws = openWorkspace(w, { create: true, now });
  check("heads inside the workspace are refused", await code(() => openHeads(path.join(w, "heads"), { workspace: ws.dir })) === "heads-inside-workspace");
  check("so is a directory that contains it", await code(() => openHeads(TMP, { workspace: ws.dir })) === "heads-inside-workspace");
  const heads = openHeads(h, { workspace: ws.dir, now });
  const obs = (i) => ({ kind: "evidence", agent_id: "a", agent_ref: `r${i}`, source: { system: "s", uri: `u://${i}` }, source_revision: "1", content_digest: "sha256:" + String(i).repeat(64).slice(0, 64), observed_at: "2026-12-01T00:00:00Z" });
  const open = (o = {}) => guardedKnowledge({ heads, db: ws.db, environment: "intel-dev", now, ...o });
  let k = await open();
  await k.observe(obs(1));
  check("logs with events and no recorded head are refused", await code(() => open()) === "heads-missing");
  check("unless someone says so once", (await (await open({ first: true })).keep()).seq === 1);
  k = await open(); await k.observe(obs(2)); const kept = await k.keep();
  check("a repeat records nothing", (await k.keep()).status === "unchanged" && fs.readdirSync(h).length === 2 && kept.seq === 2);
  check("an entry is never written again", (fs.statSync(path.join(h, "000002.json")).mode & 0o222) === 0);
  await k.observe(obs(3));
  check("events after the head are accepted", (await (await open()).load()).heads.crosswalk.seq > heads.latest().entry.heads.crosswalk.seq);

  const good = heads.latest().entry.heads, less = { ...good, crosswalk: { seq: good.crosswalk.seq - 1, hash: "a".repeat(64) } };
  check("a shorter log cannot be recorded", await code(() => heads.record(less)) === "heads-refused");
  check("nor another history of the same length", await code(() => heads.record({ ...good, crosswalk: { ...good.crosswalk, hash: "a".repeat(64) } })) === "heads-refused");
  check("nor heads with a stream missing", await code(() => heads.record({ crosswalk: good.crosswalk })) === "heads-refused");
  ws.close();

  tamper(w, `DELETE FROM ei_event_log WHERE stream = 'crosswalk' AND seq >= ${good.crosswalk.seq}`);
  let cut = openWorkspace(w);
  check("control: without heads the cut log looks sound", await code(() => guardedKnowledge({ heads: { latest: () => null }, first: true, db: cut.db, environment: "intel-dev" })) === "none");
  check("a log cut short of the recorded head is refused", /shorter than the recorded head/.test(await code(() => guardedKnowledge({ heads, db: cut.db, environment: "intel-dev" }))));
  cut.close();
  const e2 = path.join(h, "000002.json"), saved = fs.readFileSync(e2);
  fs.rmSync(e2);
  fs.writeFileSync(path.join(h, "000003.json"), saved);
  check("a missing entry shows", await code(() => heads.latest()) === "heads-broken");
  fs.rmSync(path.join(h, "000003.json"));
  const e1 = path.join(h, "000001.json"), first = fs.readFileSync(e1); fs.chmodSync(e1, 0o600);
  fs.writeFileSync(e2, saved); fs.writeFileSync(e1, String(first).replace("2026-12-20T00:00:00.000Z", "2026-12-20T00:00:01.000Z"));
  check("a changed earlier entry shows", await code(() => heads.latest()) === "heads-broken");
  fs.writeFileSync(e1, first);
  check("control: the original entries verify", heads.latest().entry.seq === 2);
  fs.writeFileSync(path.join(h, ".DS_Store"), "x");
  check("a hidden file of a synchronised folder is not an entry", heads.latest().entry.seq === 2);
  fs.writeFileSync(path.join(h, "note.txt"), "x");
  check("a file that is no entry is refused", await code(() => heads.latest()) === "heads-broken");
}

// ── register: import ────────────────────────────────────────────────────────
{
  const { w, h } = await fresh();
  check("linking before an import is refused", (await run("link", "--workspace", w, "--heads", h)).report.error === "nothing-imported");
  const a = await run("import", "--workspace", w, "--export", path.join(FIX, "v1"));
  check("an export is imported and its counts reconcile", a.code === 0 && a.report.status === "imported" && a.report.report.counts_reconcile, a.report.status);
  const before = count(w, "ei_register_rows");
  const again = await run("import", "--workspace", w, "--export", path.join(FIX, "v1"));
  check("the same export again writes nothing", again.report.status === "already-imported" && count(w, "ei_register_rows") === before && count(w, "ei_register_snapshots") === 1);
  const l1 = await run("link", "--workspace", w, "--heads", h);
  check("every accepted row gets an identity", l1.code === 0 && l1.report.snapshots[0].results.created === a.report.report.totals.rows_accepted, l1.report);
  const events = count(w, "ei_event_log");
  const l2 = await run("link", "--workspace", w, "--heads", h);
  check("linking again changes nothing", l2.report.heads.status === "unchanged" && count(w, "ei_event_log") === events, l2.report.heads);
  const b = await run("import", "--workspace", w, "--export", path.join(FIX, "v2"));
  check("a later export adds versions for changed and new rows only", b.report.report.totals.changed === 1 && b.report.report.totals.added === 1 && count(w, "ei_register_rows") === before + 2, b.report.report.totals);
  const l3 = await run("link", "--workspace", w, "--heads", h);
  check("a changed row keeps its identity and gets a revision", l3.report.snapshots[1].results.new_revision === 1 && l3.report.snapshots[1].results.created === 1, l3.report.snapshots);
  const ws = openWorkspace(w), k = await guardedKnowledge({ heads: openHeads(h, { workspace: w }), db: ws.db, environment: "intel-dev" });
  const s = await k.load(), id = rowIdentity(s.xw, CONTRACT, "Evidence Log", "EL-002");
  check("the row is found by its identity", id.status === "resolved" && s.xw.canonicals.get(id.chain[0]).revisions.length === 2, id);
  check("linking gives no usage right", s.ledger.log.length === 0 && s.adm.items.size === 0);
  ws.close();
  const st = await run("status", "--workspace", w, "--heads", h);
  check("status names snapshots, identities and heads", st.code === 0 && st.report.snapshots.length === 2 && st.report.identities === 19 && Object.values(st.report.heads.events_after).every((x) => x === 0), st.report);
}

// ── register: refusals ──────────────────────────────────────────────────────
{
  const copy = (from, change) => { const d = dir("export"); fs.cpSync(path.join(FIX, from), d, { recursive: true }); change(d); return d; };
  const { w } = await fresh();
  const imp = async (d) => (await run("import", "--workspace", w, "--export", d)).report;
  check("a changed file is refused", (await imp(copy("v1", (d) => fs.appendFileSync(path.join(d, "evidence-log.csv"), "x")))).status === "failed");
  check("an export without a manifest is refused", (await imp(copy("v1", (d) => fs.rmSync(path.join(d, "manifest.json"))))).error === "no-manifest");
  check("a link in an export is refused", (await imp(copy("v1", (d) => { fs.rmSync(path.join(d, "evidence-log.csv")); fs.symlinkSync(path.join(FIX, "v1/evidence-log.csv"), path.join(d, "evidence-log.csv")); }))).error === "export-not-plain");
  check("a file over the contract's limit is refused before it is read", (await imp(copy("v1", (d) => { fs.truncateSync(path.join(d, "evidence-log.csv"), CONTRACT.export.max_file_bytes + 1); }))).error === "export-too-large");
  check("nothing of a refused export is stored", count(w, "ei_artifacts") === 0 && count(w, "ei_register_snapshots") === 0);
  const dev = await run("import", "--workspace", w, "--export", path.join(FIX, "deviant"));
  check("blocking deviations give exit code 1 and stay visible", dev.code === 1 && dev.report.status === "imported" && dev.report.report.totals.blocking > 0, dev.report.status);
  const l = await run("link", "--workspace", w, "--heads", dir("h"));
  check("blocked sheets and refused rows are listed as not linked", l.code === 0 && l.report.snapshots[0].not_linked.some((x) => x.reason === "sheet-not-imported") && l.report.snapshots[0].not_linked.some((x) => x.reason === "row-rejected"), l.report);
}

// ── register: verified link ─────────────────────────────────────────────────
{
  const bad = async (sql, file) => { const { w, h } = await fresh("v1", "v2"); tamper(w, sql, file); const r = await run("link", "--workspace", w, "--heads", h); return { ...r, events: count(w, "ei_event_log") }; };
  const refused = (r) => r.code === 1 && r.events === 0;
  const row = await bad("UPDATE ei_register_rows SET data_json = replace(data_json, 'EL-001', 'EL-009') WHERE row_id = 'EL-001'");
  check("a row edited in the database is refused, and nothing is linked", refused(row) && row.report.error === "snapshot-differs", row);
  const gone = await bad("DELETE FROM ei_register_snapshot_rows WHERE row_id = 'EL-001'");
  check("so is a removed row", refused(gone) && gone.report.error === "snapshot-differs", gone);
  const obj = await bad("UPDATE objects SET bytes = CAST('id' AS BLOB)", "evidence.r2.sqlite");
  check("changed raw files are refused", refused(obj) && obj.report.error === "corrupt-object", obj);
  const miss = await bad("DELETE FROM objects", "evidence.r2.sqlite");
  check("missing raw files are refused", refused(miss) && miss.report.error === "snapshot-differs", miss);

  // An interruption between the link and its head, then a normal run.
  const { w, h } = await fresh("v1");
  const ws = openWorkspace(w), broken = { latest: () => null, record: () => { throw new Error("stopped"); } };
  check("control: the run stops after linking", await code(() => linkSnapshots({ ws, heads: broken })) === "stopped");
  ws.close();
  check("the next run asks for a decision instead of trusting the log", (await run("link", "--workspace", w, "--heads", h)).report.error === "heads-missing");
  const ok = await run("link", "--workspace", w, "--heads", h, "--first-heads");
  check("and finishes with it", ok.code === 0 && ok.report.snapshots[0].results.duplicate_replay === 18 && ok.report.heads.seq === 1, ok.report);
}

// ── processes ───────────────────────────────────────────────────────────────
{
  const { w } = await fresh();
  const cli = (...a) => new Promise((done) => { const p = spawn(process.execPath, ["--no-warnings", CLI, ...a], { stdio: ["ignore", "pipe", "pipe"] }); let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; }); p.on("close", (c) => done({ code: c, out })); });
  const both = await Promise.all([1, 2, 3].map(() => cli("import", "--workspace", w, "--export", path.join(FIX, "v1"))));
  check("three imports at once make one snapshot", both.every((r) => r.code === 0) && count(w, "ei_register_snapshots") === 1 && both.filter((r) => JSON.parse(r.out).status === "imported").length === 1, both.map((r) => r.out.slice(0, 200)));
  const h = dir("h"), one = await fresh("v1");
  await run("link", "--workspace", one.w, "--heads", one.h);
  const links = await Promise.all([1, 2].map(() => cli("link", "--workspace", w, "--heads", h)));
  const after = await run("link", "--workspace", w, "--heads", h, "--first-heads");
  check("two links at once lose nothing and add nothing twice", links.some((r) => r.code === 0) && after.code === 0 && after.report.snapshots[0].results.duplicate_replay === 18 && count(w, "ei_event_log") === count(one.w, "ei_event_log"), links.map((r) => r.out.slice(0, 300)));
  const text = fs.readFileSync(path.join(FIX, "v1/evidence-log.csv"), "utf8").split("\n")[1].split(",").filter((c) => c.length > 25);
  const all = [...both, ...links].map((r) => r.out).join("") + JSON.stringify(after.report);
  check("no report holds the text of a cell", text.length > 0 && text.every((c) => !all.includes(c.replaceAll('"', ""))), text);
  for (const [label, a] of [["no command", []], ["an unknown command", ["drop", "--workspace", w]], ["no workspace", ["import", "--export", "x"]], ["an unknown option", ["link", "--workspace", w, "--heads", "x", "--force"]], ["an option of another command", ["import", "--workspace", w, "--export", "x", "--first-heads"]]]) {
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...a], { encoding: "utf8" });
    check(`wrong usage exits 2: ${label}`, r.status === 2 && JSON.parse(r.stdout).status === "usage", r);
  }
  check("import without init is refused", (await run("import", "--workspace", dir("none"), "--export", path.join(FIX, "v1"))).report.error === "no-workspace");
  check("importExport is usable without the command line", await (async () => { const ws = openWorkspace(w); try { return (await importExport({ ws, dir: path.join(FIX, "v1") })).status; } finally { ws.close(); } })() === "already-imported");
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail || !pass ? 1 : 0);
