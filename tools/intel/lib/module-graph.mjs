// Module-graph and filesystem checks for intelligence isolation (INT-003,
// #1071; independent review finding 1). A regex over source text can be
// fooled (template-literal imports, comment markers inside strings, .ts
// bridges, symlinks). These checks use what the deploy actually bundles:
// esbuild resolves the graph from the Worker's entry, following symlinks to
// their real paths, and every input must really live under tools/intel (or
// node_modules). The reverse direction is checked from the production entry.
//
// Reads the filesystem and runs esbuild in-process (no network, no output
// written). Problems are {code, path, detail}, as in tools/intel/isolation.mjs.
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const BUILD = {
  bundle: true, write: false, metafile: true, format: "esm", platform: "node",
  conditions: ["workerd", "worker", "browser"], external: ["cloudflare:*", "node:*"], logLevel: "silent",
};

const posix = (p) => p.split(path.sep).join("/");
const under = (abs, dir) => abs === dir || abs.startsWith(dir + path.sep);

// Every module esbuild would bundle from `entry`, as real absolute paths.
export async function bundleInputs(entry, { root }) {
  const r = await build({ ...BUILD, entryPoints: [path.resolve(root, entry)], absWorkingDir: root });
  return Object.keys(r.metafile.inputs).map((p) => {
    const abs = path.resolve(root, p.replace(/^[a-z-]+:/, ""));
    try { return fs.realpathSync(abs); } catch { return abs; }
  });
}

// The intelligence entry may bundle only tools/intel and node_modules.
export async function intelGraphProblems(entry, { root }) {
  const intel = fs.realpathSync(path.join(root, "tools", "intel"));
  const nm = fs.realpathSync(path.join(root, "node_modules"));
  let inputs;
  try { inputs = await bundleInputs(entry, { root }); }
  catch (e) { return [{ code: "bundle-failed", path: entry, detail: `esbuild could not resolve the graph: ${String(e.message).split("\n")[0]}` }]; }
  return inputs.filter((p) => !under(p, intel) && !under(p, nm))
    .map((p) => ({ code: "cross-import", path: entry, detail: `bundles ${posix(path.relative(root, p))}, outside tools/intel` }));
}

// The production entry may bundle nothing from tools/intel.
export async function productionGraphProblems(entry, { root }) {
  const intel = fs.realpathSync(path.join(root, "tools", "intel"));
  let inputs;
  try { inputs = await bundleInputs(entry, { root }); }
  catch (e) { return [{ code: "bundle-failed", path: entry, detail: `esbuild could not resolve the graph: ${String(e.message).split("\n")[0]}` }]; }
  return inputs.filter((p) => under(p, intel))
    .map((p) => ({ code: "cross-import", path: entry, detail: `production bundles ${posix(path.relative(root, p))}` }));
}

// No symlink anywhere under tools/intel: a link can make a lexically
// "inside" path (main, migrations_dir, an import) resolve to production.
export function symlinkProblems({ root }) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isSymbolicLink()) out.push({ code: "symlink", path: r, detail: "symlinks are not allowed under tools/intel" });
      else if (e.isDirectory()) walk(r);
    }
  };
  if (fs.existsSync(path.join(root, "tools", "intel"))) walk("tools/intel");
  return out;
}

// A path named in the config (relative to the config's directory) must
// really resolve inside tools/intel, symlinks followed.
export function realPathProblems(configDir, rel, what, { root }) {
  const intel = fs.realpathSync(path.join(root, "tools", "intel"));
  const abs = path.resolve(root, configDir, rel || "");
  let real;
  try { real = fs.realpathSync(abs); } catch { return [{ code: `${what}-missing`, path: rel, detail: `${what} ${rel} does not exist` }]; }
  return under(real, intel) ? [] : [{ code: `${what}-outside-intel`, path: rel, detail: `${what} ${rel} really resolves to ${posix(path.relative(root, real))}` }];
}
