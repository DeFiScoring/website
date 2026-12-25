#!/usr/bin/env node
// The publish allowlist shared by both static builds (#555): the Pages build
// (scripts/build-site.mjs → dist/, target "pages") and the Worker's assets
// build (scripts/build-site.mjs --target worker → _site/, checked by
// `scripts/release-assets.mjs check-publish`). One manifest,
// scripts/publish-manifest.json; the reviewed differences between the two
// targets are its `only_pages` / `only_worker` lists. (Jekyll, which used to
// build _site/, was retired in #79.)
//
//   node scripts/publish-manifest.mjs --dir dist --target pages [--out files.json]
//       refuses (exit 1) a tree with anything outside the manifest; otherwise
//       prints the file count and, with --out, writes
//       {"target", "files": [{"path", "sha256"}]}: names and digests only,
//       never contents (the per-file record each build path keeps).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MANIFEST = JSON.parse(fs.readFileSync(path.join(here, "publish-manifest.json"), "utf8"));
export const TARGETS = ["pages", "worker"];

// Every file under dir, relative, "/"-separated, sorted. Symlinks are listed
// (so the manifest sees them) but never followed.
export function listFiles(dir) {
  if (!fs.existsSync(dir)) throw new Error(`${dir} does not exist`);
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() || e.isSymbolicLink())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
    .sort();
}

// The files that must not be published by `target`. A file is refused when
// its top-level entry is not listed (or is listed only for the other target),
// it has a forbidden extension, its base name matches a forbidden_names
// pattern (a secret or key file with an ordinary extension, #41 of the
// release checks), or any segment is a dot-file/directory.
export function checkPublishManifest(files, manifest = MANIFEST, target = "pages") {
  if (!TARGETS.includes(target)) throw new Error(`unknown publish target ${JSON.stringify(target)} (${TARGETS.join(" | ")})`);
  const other = (target === "pages" ? manifest.only_worker : manifest.only_pages) || [];
  const top = new Set(manifest.top_level.filter((t) => !other.includes(t)));
  const banned = new RegExp(`\\.(${manifest.forbidden_extensions.join("|")})$`, "i");
  const names = (manifest.forbidden_names || []).map((n) => new RegExp(n, "i"));
  return files.filter((f) => !top.has(f.split("/")[0]) || banned.test(f) || names.some((n) => n.test(f.split("/").pop())) ||
    f.split("/").some((p) => p.startsWith(".")));
}

// Names and sha256 of every published file, sorted by path; no contents.
export function fileHashes(dir) {
  return listFiles(dir).map((f) => ({ path: f, sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex") }));
}

// One message naming what a tree holds outside the manifest, or null.
export function publishProblem(dir, target) {
  const bad = checkPublishManifest(listFiles(dir), MANIFEST, target);
  return bad.length
    ? `${path.basename(dir)} holds ${bad.length} file(s) outside the publish manifest (scripts/publish-manifest.json, target ${target}): ${bad.slice(0, 10).join(", ")}${bad.length > 10 ? ", …" : ""}`
    : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  try {
    const dir = path.resolve(arg("--dir", "dist"));
    const target = arg("--target", "pages");
    const problem = publishProblem(dir, target);
    if (problem) { console.error(`✘ ${problem}`); process.exit(1); }
    const files = fileHashes(dir);
    if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify({ target, files }, null, 1) + "\n");
    console.log(`✓ ${path.basename(dir)}: ${files.length} files, all inside the publish manifest (target ${target})`);
  } catch (e) {
    console.error(`✘ ${e.message}`); process.exit(1);
  }
}
