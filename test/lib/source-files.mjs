// Source scans use the index, so generated output and local scratch cannot
// change a suite's result. Archives have no index: honour root ignore patterns
// there and never follow symlinks (including a shared node_modules directory).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function sourceFiles(root, extensions, exclude = []) {
  const skip = new Set([".git", "node_modules", "vendor", "_site", "dist", ...exclude]);
  const allowed = (rel) => !rel.split("/").some((p) => p.startsWith(".") || skip.has(p) || /^test-dist-/.test(p)) &&
    extensions.includes(path.extname(rel));
  const git = spawnSync("git", ["ls-files", "--cached", "-z", "--", "."], { cwd: root, encoding: "utf8" });
  if (git.status === 0) return [...new Set(git.stdout.split("\0").filter(Boolean))].filter(allowed).sort();
  const patterns = fs.readFileSync(path.join(root, ".gitignore"), "utf8").split(/\r?\n/)
    .map((p) => p.trim()).filter((p) => p && !/^[#!]/.test(p))
    .map((p) => new RegExp("^" + p.replace(/^\//, "").replace(/\/$/, "").split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"));
  const files = [];
  function walk(dir, prefix = "") {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + e.name;
      if (e.name.startsWith(".") || skip.has(e.name) || /^test-dist-/.test(e.name) || patterns.some((p) => p.test(e.name) || p.test(rel))) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel + "/");
      else if (e.isFile() && allowed(rel)) files.push(rel);
    }
  }
  walk(root);
  return files.sort();
}
