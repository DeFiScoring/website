// A copy of migrations/ without the named files, for a test that needs the
// schema, or rows, from before a migration. Removed when the process exits.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function migrationsWithout(root, ...names) {
  const dir = path.join(root, "migrations");
  const all = fs.readdirSync(dir).filter((f) => f.endsWith(".sql"));
  for (const n of names) if (!all.includes(n)) throw new Error(`migrationsWithout: no such migration ${n}`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "migrations-without-"));
  process.on("exit", () => fs.rmSync(out, { recursive: true, force: true }));
  for (const f of all) if (!names.includes(f)) fs.copyFileSync(path.join(dir, f), path.join(out, f));
  return out;
}
