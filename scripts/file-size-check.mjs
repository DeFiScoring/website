#!/usr/bin/env node
// No change adds a large file (#1727). Every clone and every CI run downloads
// each file ever committed, and history is not rewritten here.
//
//   node scripts/file-size-check.mjs --base <ref>    files that HEAD adds since its merge base with <ref>
//
// Files already on the base are not checked, and neither is a renamed file.
// Exceptions: scripts/file-size-allowlist.json, each with a reason.
//
// Exit 0: nothing found. Exit 1: findings. Exit 2: usage, git or allow-list error.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const LIMIT_KB = 300;

export function readAllowlist(raw) {
  if (!Array.isArray(raw?.entries)) throw new Error("allow-list: entries[] missing");
  for (const e of raw.entries) {
    if (typeof e?.path !== "string" || !e.path) throw new Error("allow-list: an entry has no path");
    if (typeof e.reason !== "string" || e.reason.trim().length < 10) throw new Error(`allow-list: ${e.path} needs a reason`);
  }
  return new Set(raw.entries.map((e) => e.path));
}

/** Added files over the limit: [{ path, kb }]. */
export function largeAdditions(root, base, allowed = new Set()) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  const from = git("merge-base", base, "HEAD").trim();
  const added = git("diff", "--name-only", "-z", "--find-renames", "--diff-filter=A", from, "HEAD").split("\0").filter(Boolean);
  if (!added.length) return [];
  const sizes = new Map(git("ls-tree", "-r", "-l", "-z", "HEAD").split("\0").filter(Boolean).map((l) => {
    const tab = l.indexOf("\t");
    return [l.slice(tab + 1), Number(l.slice(0, tab).trim().split(/\s+/)[3])];
  }));
  return added.filter((p) => sizes.get(p) > LIMIT_KB * 1024 && !allowed.has(p)).map((path) => ({ path, kb: Math.ceil(sizes.get(path) / 1024) }));
}

function main(argv) {
  if (argv.length !== 2 || argv[0] !== "--base" || !argv[1]) { console.error("usage: node scripts/file-size-check.mjs --base <ref>"); return 2; }
  let found;
  try {
    const allowed = readAllowlist(JSON.parse(fs.readFileSync(new URL("./file-size-allowlist.json", import.meta.url), "utf8")));
    found = largeAdditions(process.cwd(), argv[1], allowed);
  } catch (e) { console.error(`file-size: could not check: ${String(e.stderr || e.message).trim()}`); return 2; }
  if (!found.length) { console.log(`file-size: no added file is over ${LIMIT_KB} KB.`); return 0; }
  for (const f of found) console.log(`${f.path}: ${f.kb} KB`);
  console.log(`file-size: ${found.length} added file(s) over ${LIMIT_KB} KB. Make them smaller, or list them in scripts/file-size-allowlist.json with a reason.`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
