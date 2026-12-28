// tools/intel/local/heads.mjs: heads of the knowledge logs, kept outside the
// database that holds the logs (INT-022 #1090, INT-023 #1091, INT-025 #1093).
//
// A log's own hashes show an edit, but not that its end was cut off or that the
// whole log was written again. A head kept elsewhere shows both.
//
//   const heads = openHeads(dir);             a directory outside the workspace
//   heads.latest()                            the newest entry, or null
//   heads.record(await k.load())              keeps the present heads
//   const k = await guardedKnowledge({ heads, db, ... });
//                                             reads only a log that still holds the newest heads
//
// Each entry is a file of its own, 000001.json and up, that is made once and
// never written again. It names the SHA-256 of the entry before it, so a
// missing or changed entry shows. What this directory cannot show is that its
// own newest entries are gone: `digest` of the newest one is what to write down
// or copy to another place. The hosted form of this is docs/intel/log-heads.md.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createKnowledge } from "../lib/knowledge.mjs";
import { STREAMS } from "../lib/event-log.mjs";
import { outsideGit, within, WorkspaceError } from "./workspace.mjs";

export const SCHEMA = "intel.log-heads";
export const VERSION = 1;
const HEX = /^[0-9a-f]{64}$/, ZERO = "0".repeat(64);
const FIELDS = ["at", "heads", "prev", "schema", "seq", "version"];
const nameOf = (seq) => `${String(seq).padStart(6, "0")}.json`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isHead = (h) => h && Number.isSafeInteger(h.seq) && h.seq >= 0 && HEX.test(h.hash) && (h.seq > 0) === (h.hash !== ZERO) && Object.keys(h).length === 2;

/** Problems of one entry, or null. Later entries never name a shorter log. */
export function entryProblem(e, seq, prev) {
  if (!e || typeof e !== "object" || Object.keys(e).sort().join() !== FIELDS.join() || e.schema !== SCHEMA || e.version !== VERSION) return "malformed";
  if (e.seq !== seq) return "wrong number";
  if (e.prev !== (prev?.digest ?? ZERO)) return "does not follow the entry before it";
  if (typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at))) return "no time";
  if (Object.keys(e.heads ?? {}).sort().join() !== [...STREAMS].sort().join() || !STREAMS.every((s) => isHead(e.heads[s]))) return "malformed heads";
  for (const s of STREAMS) {
    const was = prev?.entry.heads[s], is = e.heads[s];
    if (was && (is.seq < was.seq || (is.seq === was.seq && is.hash !== was.hash))) return `${s} goes back`;
  }
  return null;
}

export function openHeads(dir, { workspace = null, now = () => Date.now() } = {}) {
  const real = outsideGit(dir, "the heads directory");
  if (workspace && (within(workspace, real) || within(real, workspace))) throw new WorkspaceError("heads-inside-workspace", "heads kept with the logs prove nothing; name a directory apart from the workspace");
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });

  /** Reads and checks the whole chain. Hidden files are not entries: a synchronised folder adds its own, and .tmp- is ours. */
  function read() {
    const files = fs.readdirSync(real).filter((f) => !f.startsWith(".")).sort();
    let last = null;
    files.forEach((f, i) => {
      if (f !== nameOf(i + 1)) throw new WorkspaceError("heads-broken", `expected ${nameOf(i + 1)}, found ${f}`);
      const bytes = fs.readFileSync(path.join(real, f));
      let entry;
      try { entry = JSON.parse(bytes.toString("utf8")); } catch { entry = null; }
      const p = entryProblem(entry, i + 1, last);
      if (p) throw new WorkspaceError("heads-broken", `${f}: ${p}`);
      last = { entry, digest: sha(bytes) };
    });
    return last;
  }

  return {
    dir: real,
    latest: read,
    /** heads: { stream: { seq, hash } } for every stream. Adds nothing when they are the newest already. */
    record(heads) {
      const last = read();
      if (last && STREAMS.every((s) => last.entry.heads[s].hash === heads[s]?.hash)) return { status: "unchanged", seq: last.entry.seq, digest: last.digest };
      const entry = { schema: SCHEMA, version: VERSION, seq: (last?.entry.seq ?? 0) + 1, at: new Date(now()).toISOString(), heads: Object.fromEntries(STREAMS.map((s) => [s, heads[s]])), prev: last?.digest ?? ZERO };
      const p = entryProblem(entry, entry.seq, last);
      if (p) throw new WorkspaceError("heads-refused", p);
      const bytes = Buffer.from(JSON.stringify(entry) + "\n"), tmp = path.join(real, `.tmp-${randomUUID()}`);
      const fd = fs.openSync(tmp, "wx", 0o400);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // A link fails when the name exists: of two writers one wins, and no entry is ever half written.
      try { fs.linkSync(tmp, path.join(real, nameOf(entry.seq))); } catch (e) {
        if (e.code === "EEXIST") throw new WorkspaceError("heads-moved", "another process recorded heads first; read again");
        throw e;
      } finally { fs.rmSync(tmp, { force: true }); }
      const d = fs.openSync(real, "r");
      try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
      return { status: "recorded", seq: entry.seq, digest: sha(bytes) };
    },
  };
}

/**
 * createKnowledge() that reads only a log which still holds the newest recorded
 * heads. After each change call keep(): a head that is behind the log is safe,
 * it only leaves the newest events unprotected until the next one.
 * Without any entry a log that already has events is refused: whoever starts
 * keeping heads says so once with `first`, after looking at the log.
 */
export async function guardedKnowledge({ heads, first = false, ...options }) {
  const last = heads.latest();
  const k = createKnowledge({ ...options, recorded: last?.entry.heads ?? {} });
  const now = await k.load();
  if (!last && !first && Object.values(now.heads).some((h) => h.seq > 0)) throw new WorkspaceError("heads-missing", "the logs have events and no head was ever recorded for them");
  return { ...k, keep: async () => heads.record((await k.load()).heads) };
}
