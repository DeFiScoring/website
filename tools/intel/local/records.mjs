// tools/intel/local/records.mjs: small files the local commands keep beside
// the workspace's database (INT-011 #1079, INT-012 #1080).
//
//   openBeside(ws, name, schema)       one SQLite file in the workspace, private to its owner
//   openRecordStore(ws, { delivered })  the backfill's records and checkpoints
//
// They are not part of the ei_ schema: the hosted system has no such tables.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contentHash } from "../lib/backfill.mjs";

export function openBeside(ws, name, schema) {
  const file = path.join(ws.dir, name);
  fs.closeSync(fs.openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;"); db.exec(schema); } catch (e) { db.close(); throw e; }
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY NOT NULL, hash TEXT NOT NULL, record TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS conflicts (id TEXT NOT NULL, kept TEXT NOT NULL, offered TEXT NOT NULL, PRIMARY KEY (id, kept, offered)) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS checkpoints (request TEXT PRIMARY KEY NOT NULL, checkpoint TEXT NOT NULL) STRICT, WITHOUT ROWID;`;

/**
 * createMemoryStore() of ../lib/backfill.mjs as a file: the same put, has, get,
 * records, hashes, conflicts and toJSON, and every put is on disk when it returns.
 *
 * An artifact with a receipt is never handed to ingestion again, so records
 * collected without delivery live in a file of their own. Otherwise a later
 * delivery would pass over them without a word.
 */
export function openRecordStore(ws, { delivered = false } = {}) {
  const db = openBeside(ws, delivered ? "backfill-delivered.sqlite" : "backfill.sqlite", SCHEMA);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    put(record) {
      if (!record?.id) throw new Error("record without id");
      const hash = contentHash(record);
      if (Number(db.prepare("INSERT INTO records (id, hash, record) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(record.id, hash, JSON.stringify(record)).changes)) return "added";
      const have = db.prepare("SELECT hash FROM records WHERE id = ?").get(record.id).hash;
      if (have === hash) return "duplicate";
      db.prepare("INSERT INTO conflicts (id, kept, offered) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(record.id, have, hash);
      return "conflict";
    },
    has: (id) => db.prepare("SELECT 1 FROM records WHERE id = ?").get(id) !== undefined,
    get(id) { const r = db.prepare("SELECT record FROM records WHERE id = ?").get(id); return r ? JSON.parse(r.record) : null; },
    records: (kind = null) => all("SELECT record FROM records WHERE ?1 IS NULL OR json_extract(record, '$.kind') = ?1", kind).map((r) => JSON.parse(r.record)).sort(byId),
    hashes: () => Object.fromEntries(all("SELECT id, hash FROM records").map((r) => [r.id, r.hash]).sort()),
    get conflicts() { return all("SELECT id, kept, offered FROM conflicts ORDER BY id, kept, offered").map((r) => ({ ...r })); },
    toJSON() { return { records: this.records(), conflicts: this.conflicts }; },
    loadCheckpoint(request) { const r = db.prepare("SELECT checkpoint FROM checkpoints WHERE request = ?").get(request); return r ? JSON.parse(r.checkpoint) : null; },
    saveCheckpoint(request, cp) { db.prepare("INSERT INTO checkpoints (request, checkpoint) VALUES (?, ?) ON CONFLICT (request) DO UPDATE SET checkpoint = excluded.checkpoint").run(request, JSON.stringify(cp)); },
    close: () => db.close(),
  };
}
