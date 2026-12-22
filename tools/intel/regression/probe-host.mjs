/* Child-process host for one regression probe (INT-040, #1108).
 *
 *   node --import <repo>/test/lib/net-guard.mjs probe-host.mjs <probe.mjs> <tree-dir>  < input.json
 *
 * Runs in a fresh process per revision so module caches never leak between the
 * failing, fixing and head trees. The probe gets `load(rel)`, which imports a
 * module from the materialised tree only, and the fixture's input. The parent
 * runs this host under Node's permission model (reads limited to the tree,
 * its dependencies and the probe; no writes, child processes or workers), so
 * the tree boundary holds for fs and import() too, not only for load(). It
 * prints one line `RF-RESULT <nonce> <json>`; a probe that throws is a probe crash, which is not
 * the same as the subject code failing (a probe catches and reports those).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const [probePath, treeDir] = process.argv.slice(2);
// stdin carries { nonce, input }. The nonce stays in this module's scope; the
// probe receives only the input, so it cannot print a result line of its own.
const { nonce, input } = JSON.parse(readFileSync(0, "utf8") || "{}");
const root = path.resolve(treeDir);
const load = (rel) => {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("load outside the replay tree");
  return import(pathToFileURL(abs).href);
};

let out;
try {
  const mod = await import(pathToFileURL(path.resolve(probePath)).href);
  const output = await mod.default({ load, input, treeDir: root });
  out = { ok: true, output };
} catch (e) {
  out = { ok: false, error_kind: "probe_crash", error_name: e?.name || "Error" };
  // The message goes to stderr only (for the person debugging the probe); it is
  // never copied into the replay result, which carries the error class alone.
  if (process.env.RF_DEBUG === "1") console.error(e);
}
process.stdout.write(`RF-RESULT ${nonce} ` + JSON.stringify(out) + "\n");
