// Commit-pinned file snapshots for the code index (INT-035, #1103).
//
// INT-031 (#1099) lists a commit under an exclusion policy: use its
// pinnedSnapshot (repo-index.mjs) for a real repository. The index only needs
// this interface:
//   snapshot.commit          a 40-hex commit id (or a synthetic id in fixtures)
//   snapshot.paths()         sorted repository-relative paths in scope
//   snapshot.blob(path)      the git blob id of that path at the commit
//   snapshot.read(path)      its text (only called for added or changed files)
// gitSnapshot reads a local clone with plain git plumbing and never runs code
// from the commit. memorySnapshot serves synthetic fixtures. Both compute the
// same blob id (git's: sha1 of "blob <bytes>\0<content>"), so a fixture and a
// clone agree on what "unchanged" means.

import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { HELDOUT_PATHS } from "../lib/heldout-policy.js";

export const blobId = (text) => {
  const buf = Buffer.from(text, "utf8");
  return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
};

/** Paths that are never indexed, whatever the include list says. */
export const ALWAYS_EXCLUDED = Object.freeze([
  /(^|\/)node_modules\//,
  /(^|\/)\.git\//,
  ...HELDOUT_PATHS,
]);

export const DEFAULT_MAX_BYTES = 512 * 1024;
const SAFE_PATH = /^[A-Za-z0-9_.@+\-][A-Za-z0-9_.@+\-\/ ]*$/;

/**
 * Scope: include prefixes (repository-relative, ending in "/" or a file path),
 * extra exclude patterns, a size cap. A path that is absolute, has a "." or
 * ".." segment, or holds characters outside SAFE_PATH is out of scope.
 */
export function makeScope({ include = [""], exclude = [], maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const ex = [...ALWAYS_EXCLUDED, ...exclude.map((e) => e instanceof RegExp ? e : new RegExp(e))];
  return {
    include: [...include], maxBytes,
    accepts(p) {
      if (typeof p !== "string" || !SAFE_PATH.test(p) || p.split("/").some((s) => s === "" || s === "." || s === "..")) return false;
      if (!include.some((i) => i === "" || p === i || (i.endsWith("/") && p.startsWith(i)))) return false;
      return !ex.some((r) => r.test(p));
    },
  };
}

const isText = (s) => !s.includes("\u0000");

export function memorySnapshot(commit, files, scope = makeScope()) {
  const map = new Map();
  for (const [p, t] of Object.entries(files)) if (scope.accepts(p) && Buffer.byteLength(t) <= scope.maxBytes && isText(t)) map.set(p, t);
  const paths = [...map.keys()].sort();
  return { commit, paths: () => paths, blob: (p) => blobId(map.get(p)), read: (p) => map.get(p) };
}

/**
 * A commit id must always mean the same bytes. refs/replace/ lets a clone
 * substitute another object for it, so replacement is switched off.
 */
export const GIT_ENV = Object.freeze({ GIT_NO_REPLACE_OBJECTS: "1" });
export const git = (repo, args, input) => execFileSync("git", ["-C", repo, ...args], { input, maxBuffer: 1 << 30, encoding: "buffer", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV } });

/** Reads blobs by id in one `git cat-file --batch`; returns Map oid -> Buffer. */
export function readBlobs(repo, oids) {
  const uniq = [...new Set(oids)];
  const out = new Map();
  if (!uniq.length) return out;
  const r = spawnSync("git", ["-C", repo, "cat-file", "--batch"], { input: uniq.join("\n") + "\n", maxBuffer: 1 << 30, env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error("cat_file_failed");
  const buf = r.stdout;
  let i = 0;
  for (const oid of uniq) {
    const nl = buf.indexOf(10, i);
    const header = buf.subarray(i, nl).toString("utf8").split(" ");
    if (header[0] !== oid || header[1] !== "blob") throw new Error("cat_file_mismatch");
    const n = Number(header[2]);
    out.set(oid, buf.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return out;
}

/** Resolves a revision name to a full commit id. Refuses anything else. */
export function resolveCommit(repo, rev) {
  if (typeof rev !== "string" || rev.startsWith("-")) throw new Error("bad_revision");
  return git(repo, ["rev-parse", "--verify", "--end-of-options", rev + "^{commit}"]).toString().trim();
}

export function gitSnapshot(repo, rev, scope = makeScope()) {
  const commit = resolveCommit(repo, rev);
  const out = git(repo, ["ls-tree", "-r", "-z", "--full-tree", "--long", commit]).toString("utf8");
  const blobs = new Map();
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, type, oid, size] = rec.slice(0, tab).split(/\s+/);
    const p = rec.slice(tab + 1);
    // Regular files only: no symlinks (120000) and no submodules.
    if (type !== "blob" || !/^100(644|755)$/.test(mode) || Number(size) > scope.maxBytes || !scope.accepts(p)) continue;
    blobs.set(p, oid);
  }
  // A file with a NUL byte is binary, the rule memorySnapshot uses. It is read
  // from the content, not from `git diff --numstat`: that honours the checked-out
  // .gitattributes, so a dirty working tree would change a pinned commit's index.
  const content = readBlobs(repo, [...blobs.values()]);
  const paths = [...blobs.keys()].filter((p) => !content.get(blobs.get(p)).includes(0)).sort();
  const read = (p) => (blobs.has(p) ? content.get(blobs.get(p)).toString("utf8") : undefined);
  return { commit, paths: () => paths, blob: (p) => blobs.get(p), read };
}

/**
 * Files that differ between two commits, as git reports them with renames
 * off (a rename is a delete and an add). Used to cross-check the index's own
 * delta, which is computed from blob ids and does not depend on this.
 */
export function gitChangedPaths(repo, from, to) {
  const out = git(repo, ["diff", "--name-status", "-z", "--no-renames", resolveCommit(repo, from), resolveCommit(repo, to)]).toString("utf8").split("\0");
  const r = { added: [], modified: [], deleted: [] };
  for (let i = 0; i + 1 < out.length; i += 2) {
    const s = out[i][0];
    (s === "A" ? r.added : s === "D" ? r.deleted : r.modified).push(out[i + 1]);
  }
  for (const k of Object.keys(r)) r[k].sort();
  return r;
}
