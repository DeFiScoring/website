// tools/intel/local/workspace.mjs: the intelligence system's database and
// buckets as files on one machine (INT-019 #1087, INT-020 #1088).
//
//   const ws = openWorkspace(dir, { create: true });
//   ws.db                                      D1-shaped, all migrations applied
//   ws.buckets.evidence | quarantine | releases   R2-shaped
//   ws.close();
//
// It lets the libraries under tools/intel/lib run for real without a hosted
// account: the same code gets the same bindings, only local. It is no
// production store: there is no network, no other user and no copy.
//
// The directory holds collected records, so it is private to its owner and may
// not lie inside a git checkout, where it could be committed.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { migrationFiles, MIGRATIONS_DIR } from "../lib/d1-schema.mjs";

export const BUCKETS = Object.freeze(["evidence", "quarantine", "releases"]);
export const MARKER = "intel-workspace.json";
const FORMAT = 1;
const BUSY_MS = 5000;

export class WorkspaceError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "WorkspaceError"; this.code = code; }
}

/** The path with every link resolved, for a path whose last parts may not exist yet. */
function realPath(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) return fs.realpathSync(abs);
  const up = path.dirname(abs);
  return up === abs ? abs : path.join(realPath(up), path.basename(abs));
}

/** Refuses a directory inside a git checkout. Returns its real path. */
export function outsideGit(dir, what = "the directory") {
  if (typeof dir !== "string" || !dir) throw new WorkspaceError("no-directory", `${what} is not named`);
  const real = realPath(dir);
  for (let d = real; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) throw new WorkspaceError("inside-git", `${what} is inside a git checkout, where it could be committed`);
    if (d === path.dirname(d)) return real;
  }
}

/** Is `inner` the same as `outer` or below it? Both are real paths. */
export const within = (outer, inner) => { const r = path.relative(outer, inner); return r === "" || (!r.startsWith(`..${path.sep}`) && r !== ".." && !path.isAbsolute(r)); };

// ── D1 shape ────────────────────────────────────────────────────────────────
const D1_MAX_PARAMS = 100, D1_MAX_VALUE = 2_000_000;
const sizeOf = (v) => (typeof v === "string" ? Buffer.byteLength(v) : v?.byteLength ?? 0);

/** The part of D1 that the intel code uses, over node:sqlite. Keeps D1's parameter limits, so code that passes here fits there. */
export function d1Over(sqlite) {
  const statement = (sql, args = []) => {
    const run = (mode) => {
      const st = sqlite.prepare(sql);
      if (mode === "all" || st.columns().length) return { results: st.all(...args).map((r) => ({ ...r })), success: true, meta: { changes: 0 } };
      const r = st.run(...args);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    };
    return {
      sql, run_: run,
      bind(...v) {
        if (v.length > D1_MAX_PARAMS) throw new RangeError(`at most ${D1_MAX_PARAMS} parameters`);
        for (const x of v) {
          if (x === undefined) throw new TypeError("undefined is not a D1 value");
          if (sizeOf(x) > D1_MAX_VALUE) throw new RangeError("a value is over 2 MB");
        }
        return statement(sql, v.map((x) => (typeof x === "boolean" ? Number(x) : x)));
      },
      async all() { return run("all"); },
      async run() { return run("run"); },
      async first(column) {
        const row = run("all").results[0] ?? null;
        if (column === undefined || row === null) return row;
        if (!Object.hasOwn(row, column)) throw new Error(`no column ${column}`);
        return row[column];
      },
    };
  };
  return {
    prepare: (sql) => statement(sql),
    /** All or none, like D1. */
    async batch(list) {
      sqlite.exec("BEGIN IMMEDIATE");
      try { const out = list.map((s) => s.run_("run")); sqlite.exec("COMMIT"); return out; } catch (e) {
        try { sqlite.exec("ROLLBACK"); } catch { /* SQLite ended it already */ }
        throw e;
      }
    },
  };
}

// ── R2 shape ────────────────────────────────────────────────────────────────
const R2_SCHEMA = `CREATE TABLE IF NOT EXISTS objects (
  key TEXT PRIMARY KEY NOT NULL, bytes BLOB NOT NULL, etag TEXT NOT NULL, sha256 TEXT,
  http_metadata TEXT NOT NULL, custom_metadata TEXT NOT NULL, uploaded INTEGER NOT NULL) STRICT, WITHOUT ROWID`;
const hexBuffer = (hex) => { const b = Buffer.from(hex, "hex"); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };

/** The part of R2 that the intel code uses. Each bucket is one file, so a conditional put is one transaction. */
export function r2Over(sqlite, { now = () => Date.now() } = {}) {
  sqlite.exec(R2_SCHEMA);
  const object = (r, bytes) => {
    const o = {
      key: r.key, size: Number(r.size), etag: r.etag, httpEtag: `"${r.etag}"`, uploaded: new Date(Number(r.uploaded)),
      httpMetadata: JSON.parse(r.http_metadata), customMetadata: JSON.parse(r.custom_metadata),
      checksums: { sha256: r.sha256 ? hexBuffer(r.sha256) : undefined, toJSON: () => ({ sha256: r.sha256 ?? undefined }) },
    };
    if (bytes) { o.arrayBuffer = async () => bytes.slice().buffer; o.text = async () => new TextDecoder().decode(bytes); }
    return o;
  };
  const META = "key, length(bytes) AS size, etag, sha256, http_metadata, custom_metadata, uploaded";
  const head = (key) => sqlite.prepare(`SELECT ${META} FROM objects WHERE key = ?`).get(key);
  return {
    async head(key) { const r = head(key); return r ? object(r) : null; },
    async get(key) { const r = sqlite.prepare(`SELECT ${META}, bytes FROM objects WHERE key = ?`).get(key); return r ? object(r, r.bytes) : null; },
    async put(key, value, { sha256, onlyIf, httpMetadata = {}, customMetadata = {} } = {}) {
      if (typeof key !== "string" || !key || Buffer.byteLength(key) > 1024) throw new Error("put: invalid key");
      for (const c of Object.keys(onlyIf ?? {})) if (!["etagDoesNotMatch", "etagMatches"].includes(c) || (c === "etagDoesNotMatch" && onlyIf[c] !== "*")) throw new Error(`put: condition ${c} is not supported here`);
      const bytes = typeof value === "string" ? Buffer.from(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (sha256 !== undefined && (typeof sha256 === "string" ? sha256 : Buffer.from(sha256).toString("hex")) !== actual) throw new Error("put: the SHA-256 checksum does not match the bytes");
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const cur = head(key);
        const met = !(onlyIf?.etagDoesNotMatch === "*" && cur) && !(onlyIf?.etagMatches !== undefined && cur?.etag !== onlyIf.etagMatches);
        // node:sqlite binds an empty array as NULL, hence the COALESCE.
        if (met) sqlite.prepare("INSERT INTO objects (key, bytes, etag, sha256, http_metadata, custom_metadata, uploaded) VALUES (?, COALESCE(?, x''), ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes, etag = excluded.etag, sha256 = excluded.sha256, http_metadata = excluded.http_metadata, custom_metadata = excluded.custom_metadata, uploaded = excluded.uploaded")
          .run(key, bytes, actual.slice(0, 32), sha256 === undefined ? null : actual, JSON.stringify(httpMetadata), JSON.stringify(customMetadata), now());
        const row = met ? head(key) : null;
        sqlite.exec("COMMIT");
        return row ? object(row) : null;
      } catch (e) { try { sqlite.exec("ROLLBACK"); } catch { /* ended already */ } throw e; }
    },
    async delete(keys) { const st = sqlite.prepare("DELETE FROM objects WHERE key = ?"); for (const k of [keys].flat()) st.run(k); },
    async list({ prefix = "", limit = 1000, cursor, startAfter } = {}) {
      const after = cursor ?? startAfter ?? "", n = Math.min(Math.max(1, limit), 1000);
      const rows = sqlite.prepare(`SELECT ${META} FROM objects WHERE key > ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?`).all(after, [...prefix].length, prefix, n + 1);
      const page = rows.slice(0, n), truncated = rows.length > n;
      return { objects: page.map((r) => object(r)), truncated, delimitedPrefixes: [], ...(truncated ? { cursor: page.at(-1).key } : {}) };
    },
  };
}

// ── the workspace ───────────────────────────────────────────────────────────
function applyMigrations(sqlite, dir) {
  const has = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ei_schema_versions'").get();
  const done = has ? sqlite.prepare("SELECT version, name FROM ei_schema_versions ORDER BY version").all() : [];
  const files = migrationFiles(dir);
  if (done.length > files.length) throw new WorkspaceError("schema-newer", `the workspace has schema version ${done.length}, this checkout has ${files.length}`);
  done.forEach((d, i) => { if (Number(d.version) !== i + 1 || `${d.name}.sql` !== files[i]) throw new WorkspaceError("schema-differs", `migration ${i + 1} in the workspace is ${d.name}, here it is ${files[i]}`); });
  for (const f of files.slice(done.length)) {
    sqlite.exec("BEGIN IMMEDIATE");
    try { sqlite.exec(fs.readFileSync(path.join(dir, f), "utf8")); sqlite.exec("COMMIT"); } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  }
}

function openFiles(real, now) {
  const open = [];
  const close = () => { for (const d of open.splice(0)) d.close(); };
  const file = (name) => {
    const p = path.join(real, name);
    if (!fs.existsSync(p)) fs.closeSync(fs.openSync(p, "wx", 0o600));
    const db = new DatabaseSync(p);
    open.push(db);
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;`);
    return db;
  };
  try {
    const sqlite = file("intel.sqlite");
    return { sqlite, buckets: Object.fromEntries(BUCKETS.map((b) => [b, r2Over(file(`${b}.r2.sqlite`), { now })])), close };
  } catch (e) { close(); throw e; }
}
const writeMarker = (real, now) => fs.writeFileSync(path.join(real, MARKER), JSON.stringify({ schema: "intel.local-workspace", version: FORMAT, created_at: new Date(now()).toISOString() }) + "\n", { flag: "wx", mode: 0o600 });

/**
 * A new workspace without tables, for a restore to fill. It becomes a workspace
 * only with finish(): stopped before that, it has no marker and nothing opens it.
 */
export function blankWorkspace(dir, { now = () => Date.now() } = {}) {
  const real = outsideGit(dir, "the workspace");
  if (fs.existsSync(real)) throw new WorkspaceError("not-empty", `${dir} exists; a restore needs a new directory`);
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  const f = openFiles(real, now);
  return { dir: real, ...f, db: d1Over(f.sqlite), finish() { applyMigrations(f.sqlite, MIGRATIONS_DIR); f.close(); writeMarker(real, now); }, discard() { f.close(); fs.rmSync(real, { recursive: true, force: true }); } };
}

/** Opens a workspace. A missing one is made only with `create`, so a mistyped path is an error and not an empty system. */
export function openWorkspace(dir, { create = false, now = () => Date.now(), migrations = MIGRATIONS_DIR } = {}) {
  const real = outsideGit(dir, "the workspace");
  const marker = path.join(real, MARKER);
  if (!fs.existsSync(marker)) {
    if (!create) throw new WorkspaceError("no-workspace", `${dir} is not an intel workspace; create it first`);
    if (fs.existsSync(real) && fs.readdirSync(real).length) throw new WorkspaceError("not-empty", `${dir} holds other files`);
    fs.mkdirSync(real, { recursive: true, mode: 0o700 });
    writeMarker(real, now);
  }
  let m;
  try { m = JSON.parse(fs.readFileSync(marker, "utf8")); } catch { m = null; }
  if (m?.schema !== "intel.local-workspace" || m.version !== FORMAT) throw new WorkspaceError("bad-marker", `${MARKER} is not one of this version`);
  const f = openFiles(real, now);
  try {
    applyMigrations(f.sqlite, migrations);
    return { dir: real, ...f, db: d1Over(f.sqlite) };
  } catch (e) { f.close(); throw e; }
}
