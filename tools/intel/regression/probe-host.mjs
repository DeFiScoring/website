/* Child-process host for one regression probe (INT-040, #1108).
 *
 *   node --import <repo>/test/lib/net-guard.mjs probe-host.mjs <probe.mjs> <tree-dir>  < input.json
 *
 * Runs in a fresh process per revision so module caches never leak between the
 * failing, fixing and head trees. The probe gets `load(rel)`, which imports a
 * module from the materialised tree only, and the fixture's input. It prints one
 * line `RF-RESULT <json>`; a probe that throws is a probe crash, which is not
 * the same as the subject code failing (a probe catches and reports those).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const [probePath, treeDir] = process.argv.slice(2);
const input = JSON.parse(readFileSync(0, "utf8") || "null");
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
process.stdout.write("RF-RESULT " + JSON.stringify(out) + "\n");
