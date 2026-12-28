#!/usr/bin/env node
// tools/intel/local/register.mjs: imports Master Register exports into a local
// workspace and gives their rows identities (INT-021 #1089, INT-022 #1090).
//
//   node tools/intel/local/register.mjs init   --workspace DIR
//   node tools/intel/local/register.mjs import --workspace DIR --export DIR
//   node tools/intel/local/register.mjs link   --workspace DIR --heads DIR [--first-heads]
//   node tools/intel/local/register.mjs status --workspace DIR --heads DIR
//
// `import` stores one export as a snapshot. The same export again changes
// nothing; a later one adds versions only for rows that changed.
// `link` does not read an export. It reads every stored snapshot back from the
// evidence bucket, checks its digests and compares each accepted row with the
// database, and only then links the rows, oldest import first.
// `--first-heads` says once that the logs, which already have events, are to be
// trusted as they are now (heads.mjs).
//
// The report holds sheet names, row ids and counts, never the text of a cell.
// Exit codes: 0 done, 1 refused or failed, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createCas } from "../lib/cas.mjs";
import { importSnapshot, loadExport, planImport, canonicalJson } from "../lib/register.mjs";
import { registerDuplicates } from "../lib/register-crosswalk.mjs";
import { openWorkspace, WorkspaceError } from "./workspace.mjs";
import { guardedKnowledge, openHeads } from "./heads.mjs";

const CONTRACTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "contracts");
export const CONTRACT_VERSION = 2;
const MAX_FILES = 200;

const contractOf = (version) => {
  const f = path.join(CONTRACTS, `master-register.v${Number(version)}.json`);
  if (!fs.existsSync(f)) throw new WorkspaceError("unknown-contract", `there is no register contract version ${version} here`);
  return JSON.parse(fs.readFileSync(f, "utf8"));
};

/** The export's files: regular files of a bounded size, no links and no directories. */
function readExport(dir, contract) {
  const names = fs.readdirSync(dir);
  if (names.length > MAX_FILES) throw new WorkspaceError("export-too-large", `more than ${MAX_FILES} files`);
  const files = new Map();
  for (const n of names) {
    const st = fs.lstatSync(path.join(dir, n));
    if (!st.isFile()) throw new WorkspaceError("export-not-plain", "an export holds plain files only");
    if (st.size > contract.export.max_file_bytes) throw new WorkspaceError("export-too-large", `a file is over ${contract.export.max_file_bytes} bytes`);
    files.set(n, new Uint8Array(fs.readFileSync(path.join(dir, n))));
  }
  const manifestBytes = files.get("manifest.json");
  if (!manifestBytes) throw new WorkspaceError("no-manifest", "manifest.json is missing");
  files.delete("manifest.json");
  return { manifestBytes, files };
}

export const evidenceCas = (ws) => createCas({ bucket: ws.buckets.evidence, bucketName: "evidence" });

export async function importExport({ ws, dir, now }) {
  const contract = contractOf(CONTRACT_VERSION);
  const bundle = await loadExport(readExport(dir, contract), contract);
  return importSnapshot({ db: ws.db, cas: evidenceCas(ws), bundle, contract, now });
}

/** One stored snapshot, read back and compared with the rows the database holds for it. */
export async function storedSnapshot({ ws, row }) {
  const cas = evidenceCas(ws), contract = contractOf(row.contract_version);
  const fail = (what) => { throw new WorkspaceError("snapshot-differs", `${row.id}: ${what}`); };
  const m = await cas.get(row.manifest_digest) ?? fail("its manifest is missing");
  let listed;
  try { listed = JSON.parse(new TextDecoder().decode(m.bytes)).sheets; } catch { fail("its manifest is unreadable"); }
  const files = new Map();
  for (const s of listed) files.set(s.file, (await cas.get(s.sha256) ?? fail(`the file of sheet ${s.name} is missing`)).bytes);
  const bundle = await loadExport({ manifestBytes: m.bytes, files }, contract);
  const plan = planImport(bundle, contract);
  if (plan.refused) fail("it is refused by the present rules");
  const sheets = (await ws.db.prepare("SELECT sheet, status, csv_digest, rows_accepted FROM ei_register_snapshot_sheets WHERE snapshot_id = ?").bind(row.id).all()).results;
  if (sheets.length !== plan.sheets.length) fail("the database lists other sheets");
  for (const s of plan.sheets) {
    const d = sheets.find((x) => x.sheet === s.name);
    if (!d || d.status !== s.status || d.csv_digest !== s.digest || d.rows_accepted !== s.accepted.length) fail(`sheet ${s.name} differs`);
    if (s.status !== "imported") continue;
    const rows = new Map((await ws.db.prepare("SELECT m.row_id, r.data_json FROM ei_register_snapshot_rows m JOIN ei_register_rows r ON r.sheet = m.sheet AND r.row_id = m.row_id AND r.version = m.version WHERE m.snapshot_id = ? AND m.sheet = ?").bind(row.id, s.name).all()).results.map((r) => [r.row_id, r.data_json]));
    if (rows.size !== s.accepted.length || s.accepted.some((a) => rows.get(a.id) !== canonicalJson(a.data))) fail(`rows of sheet ${s.name} differ`);
  }
  return { plan, manifest: bundle.manifest, contract };
}

const snapshots = async (ws) => (await ws.db.prepare("SELECT seq, id, manifest_digest, contract_version, exported_at, row_count FROM ei_register_snapshots ORDER BY seq").all()).results;

/** Links every stored snapshot. Linking one again adds nothing, so an interrupted run is simply repeated. */
export async function linkSnapshots({ ws, heads, first = false, environment = "intel-dev", now }) {
  const rows = await snapshots(ws);
  if (!rows.length) throw new WorkspaceError("nothing-imported", "import an export first");
  // Everything is checked before anything is linked.
  const inputs = [];
  for (const row of rows) inputs.push([row.id, await storedSnapshot({ ws, row })]);
  const k = await guardedKnowledge({ heads, first, db: ws.db, environment, now });
  const linked = [];
  let duplicates = [];
  for (const [id, input] of inputs) {
    const r = await k.linkRegister(input);
    if (!r.ok) throw new WorkspaceError("link-refused", `${id}: ${r.reason}`);
    linked.push({ snapshot_id: id, linked: r.linked, results: r.results, not_linked: r.not_linked });
    duplicates = r.duplicates;
  }
  return { status: "linked", snapshots: linked, duplicates, heads: await k.keep() };
}

async function status({ ws, heads, now }) {
  const last = heads.latest(), rows = await snapshots(ws);
  const k = await guardedKnowledge({ heads, db: ws.db, environment: "intel-dev", now });
  const s = await k.load();
  const register_id = contractOf(CONTRACT_VERSION).register_id;
  return {
    status: "ok", snapshots: rows.map((r) => ({ snapshot_id: r.id, exported_at: new Date(r.exported_at).toISOString(), rows: r.row_count })),
    identities: s.xw.canonicals.size, duplicates: registerDuplicates(s.xw, register_id),
    heads: { recorded: last ? { seq: last.entry.seq, digest: last.digest } : null, events_after: Object.fromEntries(Object.entries(s.heads).map(([n, h]) => [n, h.seq - (last?.entry.heads[n].seq ?? 0)])) },
  };
}

const USAGE = "usage: register.mjs init|import|link|status --workspace DIR [--export DIR] [--heads DIR] [--first-heads]";

export async function main(argv, { now = () => Date.now() } = {}) {
  let cmd, o;
  try {
    const p = parseArgs({ args: argv, allowPositionals: true, options: { workspace: { type: "string" }, export: { type: "string" }, heads: { type: "string" }, "first-heads": { type: "boolean" } } });
    [cmd] = p.positionals; o = p.values;
    const need = { init: [], import: ["export"], link: ["heads"], status: ["heads"] }[cmd], may = { link: ["first-heads"] }[cmd] ?? [];
    if (!need || p.positionals.length !== 1 || !o.workspace || need.some((n) => !o[n]) || Object.keys(o).some((n) => n !== "workspace" && !need.includes(n) && !may.includes(n))) throw new Error("usage");
  } catch { return { code: 2, report: { status: "usage", message: USAGE } }; }
  let ws;
  try {
    ws = openWorkspace(o.workspace, { create: cmd === "init", now });
    if (cmd === "init") return { code: 0, report: { status: "ready", schema_version: (await ws.db.prepare("SELECT MAX(version) AS v FROM ei_schema_versions").first("v")) } };
    if (cmd === "import") {
      const r = await importExport({ ws, dir: o.export, now });
      return { code: r.status === "refused" || r.report?.totals?.blocking ? 1 : 0, report: r };
    }
    const heads = openHeads(o.heads, { workspace: ws.dir, now });
    return { code: 0, report: cmd === "link" ? await linkSnapshots({ ws, heads, first: !!o["first-heads"], now }) : await status({ ws, heads, now }) };
  } catch (e) {
    return { code: 1, report: { status: "failed", error: e.code || "error", message: e.message } };
  } finally { ws?.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, report } = await main(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = code;
}
