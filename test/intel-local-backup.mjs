#!/usr/bin/env node
/* A restore exercise on a real workspace (INT-024 #1092, #1166): files on disk,
 * an imported register, a reviewed merge and its split, approved knowledge, and
 * log heads kept outside. Synthetic data only, no network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { main } from "../tools/intel/local/backup.mjs";
import { main as register } from "../tools/intel/local/register.mjs";
import { MARKER, openWorkspace } from "../tools/intel/local/workspace.mjs";
import { createKnowledge } from "../tools/intel/lib/knowledge.mjs";
import { guardedKnowledge, openHeads } from "../tools/intel/local/heads.mjs";
import { replay, resolve, snapshot, canonicalJson } from "../tools/intel/lib/crosswalk.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "tools/intel/local/backup.mjs"), FIX = path.join(ROOT, "test/fixtures/intel-register");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "intel-restore-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
let pass = 0, fail = 0, n = 0;
const check = (name, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(d ?? null)}`); };
const dir = (name) => path.join(TMP, `${++n}-${name}`);
const sha = (b) => createHash("sha256").update(b).digest("hex"), dg = (s) => "sha256:" + sha(s);
const DAY = 86400_000, iso = (d) => new Date(Date.now() + d * DAY).toISOString().slice(0, 19) + "Z";
const registry = { version: 1, grants: ["reviewer-a", "reviewer-b"].map((id) => ({ id, roles: ["engineering-reviewer"], granted_by: "owner-designate", granted_at: iso(-1), expires_at: iso(20) })) };
const who = (id) => ({ id, key_id: `key-${id}`, issued_at: iso(-1) });
const tamper = (w, sql, file = "intel.sqlite") => {
  const d = new DatabaseSync(path.join(w, file));
  d.exec("PRAGMA foreign_keys = OFF");
  for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) d.exec(`DROP TRIGGER ${t.name}`);
  d.exec(sql); d.close();
};

// ── a workspace with history ────────────────────────────────────────────────
const W = dir("w"), H = dir("heads");
await register(["init", "--workspace", W]);
for (const v of ["v1", "v2"]) await register(["import", "--workspace", W, "--export", path.join(FIX, v)]);
await register(["link", "--workspace", W, "--heads", H]);
const know = (ws, o = {}) => guardedKnowledge({ heads: openHeads(H, { workspace: ws.dir }), db: ws.db, registry, environment: "intel-local", ...o });
const observation = (i) => ({ kind: "knowledge", agent_id: "intel-processor", agent_ref: `rp-${i}`, source: { system: "synthetic", uri: `kb://synthetic/${i}` }, source_revision: "r1", content_digest: dg("same content"), observed_at: iso(-0.5) });
let before, a, b;
{
  const ws = openWorkspace(W), k = await know(ws);
  a = (await k.observe(observation(1))).canonical_id;
  const second = await k.observe(observation(2));
  b = second.canonical_id;
  const candidate_id = second.candidates[0].candidate_id ?? second.candidates[0];
  const merge = await k.decide(who("reviewer-a"), { command: "crosswalk", candidate_id, decision: "merge", reason: "same content", survivor: a });
  const joined = resolve((await k.load()).xw, b);
  const split = await k.decide(who("reviewer-b"), { command: "crosswalk", candidate_id, decision: "split", reason: "different sources", evidence: [dg("diff")] });
  check("control: two records were merged and split again", merge.ok && split.ok && joined.canonical_id === a, { merge, split, joined });
  before = canonicalJson(snapshot((await k.load()).xw));
  await k.keep();
  ws.close();
}
const create = async (w = W) => { const out = dir("bundle"); const r = await main(["create", "--workspace", w, "--out", out]); return { out, r, pin: r.report.manifest_sha256 }; };
{
  const w = dir("waiting"); fs.cpSync(W, w, { recursive: true });
  check("a backup of finished work warns of nothing", !("waiting_receipts" in (await create(w)).r.report));
  const ws = openWorkspace(w); await ws.buckets.quarantine.put("inbox/" + "a".repeat(64), "{}"); ws.close();
  const { r } = await create(w);
  check("a receipt that still waits is reported, because a restore cannot finish it", r.code === 0 && r.report.waiting_receipts === 1 && /finish it/.test(r.report.warning), r);
}
const restore = (from, pin, w, ...more) => main(["restore", "--from", from, "--pin", pin, "--workspace", w, ...more]);

// ── backup, loss, restore ───────────────────────────────────────────────────
const good = await create();
check("a backup is made of a workspace in use", good.r.code === 0 && good.r.report.findings.every((f) => f.severity === "info"), good.r);
check("a bundle's files are private to their owner", (fs.statSync(path.join(good.out, "manifest.json")).mode & 0o077) === 0 && (fs.statSync(good.out).mode & 0o077) === 0);
check("the bundle verifies against its pin", (await main(["verify", "--from", good.out, "--pin", good.pin])).code === 0);
const R = dir("restored");
fs.renameSync(W, W + "-lost");
{
  const r = await restore(good.out, good.pin, R, "--heads", H);
  check("the workspace is restored after it was lost", r.code === 0 && r.report.heads === "held", r);
  const ws = openWorkspace(R), k = await know(ws), s = await k.load();
  check("#1166: identities, the merge and its split come back exactly", canonicalJson(snapshot(s.xw)) === before);
  check("#1166: the same state follows from the event log alone", canonicalJson(snapshot(replay(s.xw.log))) === before);
  check("#1166: after the split each record is its own again", resolve(s.xw, a).canonical_id === a && resolve(s.xw, b).canonical_id === b, [resolve(s.xw, a), resolve(s.xw, b)]);
  check("guards still hold in the restored database", await ws.db.prepare("DELETE FROM ei_event_log").run().then(() => false, (e) => /append-only|immutable|never/.test(e.message)));
  const next = await k.observe(observation(3));
  check("work goes on in it", next.ok && (await k.keep()).status === "recorded");
  ws.close();
  const again = await register(["link", "--workspace", R, "--heads", H]);
  check("register rows still agree with their raw files", again.code === 0 && again.report.snapshots.every((x) => !x.results.created), again.report);
}

// ── an old bundle, or another one ───────────────────────────────────────────
{
  const w = dir("late"), write = fs.writeFileSync;
  let marked = false;
  fs.writeFileSync = (f, ...a) => { if (String(f) === path.join(w, MARKER)) marked = true; return write(f, ...a); };
  const r = await restore(good.out, good.pin, w, "--heads", H);
  fs.writeFileSync = write;
  check("a restore is never marked usable before the heads were checked", r.code === 1 && !marked, r);
  check("a bundle older than the recorded heads is refused: decisions would be lost", r.code === 1 && /shorter than the recorded head/.test(r.report.message) && !fs.existsSync(w), r);
  check("without heads it restores, and says that they were not checked", (await restore(good.out, good.pin, dir("plain"))).report.heads === "not checked");
  const other = await create(R);
  const wrong = await restore(other.out, good.pin, dir("swap"));
  check("an exchanged bundle does not match the pin", wrong.code === 1 && wrong.report.status === "refused", wrong);
}

// ── damage ──────────────────────────────────────────────────────────────────
{
  const damaged = async (label, change) => {
    const from = dir("damaged"), w = dir("target");
    fs.cpSync(good.out, from, { recursive: true });
    change(from);
    const r = await restore(from, good.pin, w);
    check(`refused and nothing left behind: ${label}`, r.code === 1 && !fs.existsSync(w), r);
  };
  const files = fs.readdirSync(good.out, { recursive: true }).filter((f) => fs.statSync(path.join(good.out, f)).isFile());
  const table = files.find((f) => f.endsWith("ei_event_log.jsonl")), object = files.find((f) => !f.endsWith(".jsonl") && f !== "manifest.json");
  await damaged("one byte of a table", (d) => fs.appendFileSync(path.join(d, table), "\n"));
  await damaged("one byte of an object", (d) => fs.appendFileSync(path.join(d, object), "x"));
  await damaged("a missing object", (d) => fs.rmSync(path.join(d, object)));
  await damaged("an extra file", (d) => fs.writeFileSync(path.join(d, "extra.jsonl"), "{}\n"));
  await damaged("a link in place of a file", (d) => { fs.rmSync(path.join(d, object)); fs.symlinkSync("/etc/hostname", path.join(d, object)); });
  await damaged("a manifest with its own new hash", (d) => { const f = path.join(d, "manifest.json"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("intel-local", "intel-other")); });
  const src = dir("broken"); fs.cpSync(R, src, { recursive: true });
  tamper(src, "UPDATE objects SET bytes = CAST('x' AS BLOB)", "evidence.r2.sqlite");
  const c = await create(src);
  check("a workspace with damaged objects is not backed up", c.r.code === 1 && !fs.existsSync(c.out), c.r);
}

// ── where it may write ──────────────────────────────────────────────────────
{
  const exists = await restore(good.out, good.pin, R);
  check("an existing workspace is never written into", exists.code === 1 && exists.report.error === "not-empty" && fs.existsSync(path.join(R, "intel.sqlite")));
  check("a bundle inside the workspace is refused", (await main(["create", "--workspace", R, "--out", path.join(R, "b")])).report.error === "bundle-inside-workspace");
  check("an existing bundle is not overwritten", (await main(["create", "--workspace", R, "--out", good.out])).report.error === "not-empty");
  const repo = dir("repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  check("a bundle inside a git checkout is refused", (await main(["create", "--workspace", R, "--out", path.join(repo, "b")])).report.error === "inside-git");
  check("a restore inside a git checkout is refused", (await restore(good.out, good.pin, path.join(repo, "w"))).report.error === "inside-git");
}

// ── stopped in the middle ───────────────────────────────────────────────────
{
  // Killed after the last step, the workspace is whole: every check came before it was marked.
  let stopped = 0, unusable = 0, whole = 0;
  for (const ms of [120, 200, 260, 320]) {
    const w = dir("killed");
    const p = spawn(process.execPath, ["--no-warnings", CLI, "restore", "--from", good.out, "--pin", good.pin, "--workspace", w], { stdio: "ignore" });
    const closed = new Promise((r) => p.on("close", (code, sig) => r(sig)));
    // Wait for the directory, so that the kill falls inside the restore.
    while (!fs.existsSync(w) && p.exitCode === null) await new Promise((r) => setTimeout(r, 2));
    setTimeout(() => p.kill("SIGKILL"), ms - 120);
    if (await closed !== "SIGKILL") continue;
    stopped++;
    const r = await register(["status", "--workspace", w, "--heads", dir("h")]);
    if (r.code === 1 && ["no-workspace", "bad-marker"].includes(r.report.error)) unusable++;
    else if (fs.existsSync(path.join(w, MARKER))) {
      const ws = openWorkspace(w);
      try { if (canonicalJson(snapshot((await createKnowledge({ db: ws.db, environment: "intel-local" }).load()).xw)) === before) whole++; } finally { ws.close(); }
    }
  }
  check("a restore that was killed leaves nothing that opens, or a whole workspace", stopped > 0 && unusable + whole === stopped, { stopped, unusable, whole });
}
for (const a of [[], ["create", "--workspace", R], ["restore", "--from", good.out, "--workspace", dir("x")], ["verify", "--from", good.out, "--pin", "abc"]]) {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...a], { encoding: "utf8" });
  check(`wrong usage exits 2: ${a[0] ?? "no command"}`, r.status === 2, r.stdout);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail || !pass ? 1 : 0);
