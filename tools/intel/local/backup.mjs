#!/usr/bin/env node
// tools/intel/local/backup.mjs: backs up a local workspace and restores it into
// a new one (INT-024 #1092).
//
//   node tools/intel/local/backup.mjs create  --workspace DIR --out DIR
//   node tools/intel/local/backup.mjs verify  --from DIR --pin SHA256
//   node tools/intel/local/backup.mjs restore --from DIR --pin SHA256 --workspace NEW-DIR [--heads DIR]
//
// `create` prints manifest_sha256. Keep it apart from the bundle: it is the
// `--pin`, and without it nothing shows that a whole bundle was exchanged.
// `restore` only makes a new workspace; it never writes into an existing one.
// The new one is usable only after every check passed: tables, rows, objects,
// references, schema version and, with --heads, that the logs still hold the
// newest recorded heads. If one fails, the new directory is removed.
//
// The rules are those of tools/intel/lib/backup.js. Exit codes: 0 done,
// 1 refused or failed, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { bundleFiles, createBackup, readBundle, restoreBackup, verifyBundle } from "../lib/backup.js";
import { TABLES, TARGET } from "../../../scripts/intel-backup-rehearsal.mjs";
import { blankWorkspace, openWorkspace, outsideGit, within, WorkspaceError } from "./workspace.mjs";
import { guardedKnowledge, openHeads } from "./heads.mjs";

const SOURCE = { environment: "intel-local", d1: "intel_local", r2: "intel-local" };
const short = (r) => ({ ok: r.ok, ...(r.summary ?? {}), findings: r.findings });

export async function createBundle({ workspace, out, now }) {
  const ws = openWorkspace(workspace, { now });
  try {
    const target = outsideGit(out, "the bundle");
    if (within(ws.dir, target)) throw new WorkspaceError("bundle-inside-workspace", "a bundle kept in the workspace is lost with it");
    if (fs.existsSync(target)) throw new WorkspaceError("not-empty", `${out} exists; choose a new directory`);
    const backup = await createBackup({ db: ws.sqlite, r2: ws.buckets, tables: TABLES, createdAt: new Date(now()).toISOString(), source: SOURCE, orphans: "warn" });
    // Written beside its place and renamed, so a bundle with its name is whole.
    const part = `${target}.part-${process.pid}`;
    try {
      for (const [p, bytes] of bundleFiles(backup)) {
        const f = path.join(part, p);
        fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
        fs.writeFileSync(f, bytes, { flag: "wx", mode: 0o600 });
      }
      fs.renameSync(part, target);
    } catch (e) { fs.rmSync(part, { recursive: true, force: true }); throw e; }
    // A bundle holds no ingest keys, so a receipt still waiting could never be verified again.
    const waiting = (await ws.buckets.quarantine.list({ prefix: "inbox/", limit: 1000 })).objects.length;
    return { status: "created", ...(waiting ? { waiting_receipts: waiting, warning: "a run was interrupted: finish it by collecting it again, then back up; restored, these receipts are lost" } : {}), manifest_sha256: backup.manifest.manifest_sha256, findings: backup.findings };
  } finally { ws.close(); }
}

export function loadBundle(dir) {
  const files = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (!e.isFile()) throw new WorkspaceError("bundle-not-plain", "a bundle holds plain files only");
      else files.set(path.relative(dir, f).split(path.sep).join("/"), new Uint8Array(fs.readFileSync(f)));
    }
  };
  walk(dir);
  return readBundle(files);
}

export async function restoreBundle({ from, pin, workspace, heads, now }) {
  const bundle = loadBundle(from);
  const ws = blankWorkspace(workspace, { now });
  let done = false;
  try {
    const r = await restoreBackup(bundle, { db: ws.sqlite, r2: ws.buckets, target: TARGET, expectedManifestSha256: pin });
    if (!r.ok || r.summary.restored !== true) return { status: "refused", restore: short(r) };
    ws.finish();
    const back = openWorkspace(workspace, { now });
    try {
      if (heads) await guardedKnowledge({ heads: openHeads(heads, { workspace: back.dir, now }), db: back.db, environment: "intel-dev", now });
    } finally { back.close(); }
    done = true;
    return { status: "restored", manifest_sha256: bundle.manifest.manifest_sha256, heads: heads ? "held" : "not checked", restore: short(r) };
  } finally { if (!done) ws.discard(); }
}

const USAGE = "usage: backup.mjs create --workspace DIR --out DIR | verify --from DIR --pin SHA256 | restore --from DIR --pin SHA256 --workspace NEW-DIR [--heads DIR]";

export async function main(argv, { now = () => Date.now() } = {}) {
  let cmd, o;
  try {
    const p = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(["workspace", "out", "from", "pin", "heads"].map((n) => [n, { type: "string" }])) });
    [cmd] = p.positionals; o = p.values;
    const need = { create: ["workspace", "out"], verify: ["from", "pin"], restore: ["from", "pin", "workspace"] }[cmd], may = cmd === "restore" ? ["heads"] : [];
    if (!need || p.positionals.length !== 1 || need.some((n) => !o[n]) || Object.keys(o).some((n) => !need.includes(n) && !may.includes(n)) || (o.pin && !/^[0-9a-f]{64}$/.test(o.pin))) throw new Error("usage");
  } catch { return { code: 2, report: { status: "usage", message: USAGE } }; }
  try {
    if (cmd === "create") return { code: 0, report: await createBundle({ ...o, now }) };
    if (cmd === "verify") { const r = verifyBundle(loadBundle(o.from), { expectedManifestSha256: o.pin }); return { code: r.ok ? 0 : 1, report: { status: r.ok ? "verified" : "refused", bundle: short(r) } }; }
    const report = await restoreBundle({ ...o, now });
    return { code: report.status === "restored" ? 0 : 1, report };
  } catch (e) { return { code: 1, report: { status: "failed", error: e.code || "error", message: e.message } }; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, report } = await main(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = code;
}
