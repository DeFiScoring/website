// Atomic, revision-addressed storage of code indexes (INT-035, #1103).
//
// Layout under one local directory (never inside the repository checkout):
//   objects/<sha256>.json     an index document, named by its digest
//   revisions/<commit>        the digest of that commit's index
//   CURRENT                   {"commit": ..., "digest": ...}: the published revision
// Every file is written to a temporary name in the same directory and
// renamed into place, so a reader sees either the old or the new file,
// never a partial one. CURRENT is switched last: until it is renamed, every
// reader keeps the previous revision. load() re-hashes what it reads and
// refuses an object whose content does not match its name.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { canonical, digest, validateIndex } from "./index.mjs";

const COMMIT = /^[0-9a-f]{40}$|^syn-[0-9a-z-]{1,60}$/;

export function openStore(root, { io = fs } = {}) {
  const p = (...a) => path.join(root, ...a);
  const atomicWrite = (file, data) => {
    const tmp = file + ".tmp-" + crypto.randomBytes(6).toString("hex");
    io.writeFileSync(tmp, data, { flag: "wx" });
    try { io.renameSync(tmp, file); } catch (e) { try { io.unlinkSync(tmp); } catch {} throw e; }
  };
  const ensure = () => { for (const d of ["objects", "revisions"]) io.mkdirSync(p(d), { recursive: true }); };

  function readObject(d) {
    if (!/^[0-9a-f]{64}$/.test(d)) throw new Error("bad_digest");
    const text = io.readFileSync(p("objects", d + ".json"), "utf8");
    const idx = JSON.parse(text);
    if (digest(idx) !== d) throw new Error("object_digest_mismatch");
    const errs = validateIndex(idx);
    if (errs.length) throw new Error("invalid_index:" + errs[0]);
    return idx;
  }

  return {
    root,
    /**
     * Publishes an index and makes it CURRENT, or only stores the revision with
     * { current: false }: an older commit looked at again must not become the
     * published one. Returns { commit, digest }.
     */
    publish(index, { current = true } = {}) {
      const errs = validateIndex(index);
      if (errs.length) throw new Error("invalid_index:" + errs[0]);
      if (!COMMIT.test(index.commit)) throw new Error("bad_commit");
      ensure();
      const d = digest(index);
      const body = canonical({ ...index, delta: undefined, parent: undefined });
      const obj = p("objects", d + ".json");
      if (!io.existsSync(obj)) atomicWrite(obj, body);
      else readObject(d); // an existing object must still verify
      atomicWrite(p("revisions", index.commit), d + "\n");
      if (current) atomicWrite(p("CURRENT"), JSON.stringify({ commit: index.commit, digest: d }) + "\n");
      return { commit: index.commit, digest: d };
    },
    /** The published revision, or null when nothing has been published. */
    current() {
      if (!io.existsSync(p("CURRENT"))) return null;
      const c = JSON.parse(io.readFileSync(p("CURRENT"), "utf8"));
      if (!COMMIT.test(c.commit) || !/^[0-9a-f]{64}$/.test(c.digest)) throw new Error("bad_current");
      return c;
    },
    /** The index of a commit (default: CURRENT), verified against its digest. */
    load(commit = null) {
      if (commit === null) { const c = this.current(); if (!c) return null; const idx = readObject(c.digest); if (idx.commit !== c.commit) throw new Error("current_commit_mismatch"); return idx; }
      if (!COMMIT.test(commit)) throw new Error("bad_commit");
      const f = p("revisions", commit);
      if (!io.existsSync(f)) return null;
      const idx = readObject(io.readFileSync(f, "utf8").trim());
      if (idx.commit !== commit) throw new Error("revision_commit_mismatch");
      return idx;
    },
    /** Removes objects no revision names (temporary files included). */
    gc() {
      if (!io.existsSync(p("objects"))) return [];
      const keep = new Set(io.readdirSync(p("revisions")).filter((n) => !n.includes(".tmp-")).map((n) => io.readFileSync(p("revisions", n), "utf8").trim()));
      const removed = [];
      for (const n of io.readdirSync(p("objects"))) if (!keep.has(n.replace(/\.json$/, "")) || n.includes(".tmp-")) { io.unlinkSync(p("objects", n)); removed.push(n); }
      return removed;
    },
    /** Forgets a revision (its object goes at the next gc). CURRENT cannot be dropped. */
    drop(commit) {
      const c = this.current();
      if (c && c.commit === commit) throw new Error("cannot_drop_current");
      if (!COMMIT.test(commit)) throw new Error("bad_commit");
      const f = p("revisions", commit);
      if (io.existsSync(f)) io.unlinkSync(f);
    },
  };
}
