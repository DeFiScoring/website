// Files that would change an intel deploy without a flag (INT-003, #1071;
// INT-005, #1073). Wrangler loads .env, .env.local, .env.<env> and
// .env.<env>.local from the directory it runs in, the repository root, and
// .dev.vars* from the directory of the config. A line there can rename the
// Worker, pick another environment or move the API address, after every check
// has passed. So none may exist, on disk or in git, at the root or beside an
// intel config, whatever the suffix.
//
// Reads the filesystem and runs `git ls-files`. Returns repository-relative
// paths. An error is thrown, never read as "none".
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const LOADED = /^\.(env|dev\.vars)/i;

export function envFiles(root, configs) {
  const dirs = [...new Set(["", ...configs.map((c) => path.posix.dirname(c)).map((d) => (d === "." ? "" : d))])];
  const found = new Set();
  for (const d of dirs) for (const f of fs.readdirSync(path.join(root, d))) if (LOADED.test(f)) found.add(path.posix.join(d, f));
  // Git may hold a file this checkout does not show. A tree without .git (a copy) has only its disk.
  if (fs.existsSync(path.join(root, ".git"))) {
    const g = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (g.status !== 0) throw new Error("git ls-files failed, so tracked environment files are unknown");
    for (const f of g.stdout.split("\0")) if (LOADED.test(path.posix.basename(f)) && dirs.includes(path.posix.dirname(f).replace(/^\.$/, ""))) found.add(f);
  }
  return [...found].sort();
}
