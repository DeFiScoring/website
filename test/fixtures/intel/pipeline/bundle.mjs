// Test only: bundles a real intel Worker the way wrangler does, for workerd.
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
/** @returns {Promise<{scriptPath: string, inputs: string[], dispose(): void}>} inputs are repository-relative. */
export async function bundleIntelWorker(entry = "tools/intel/worker/index.js") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-worker-"));
  const scriptPath = path.join(dir, "index.mjs");
  const r = await build({ entryPoints: [path.join(root, entry)], absWorkingDir: root, outfile: scriptPath, bundle: true, format: "esm", platform: "neutral", external: ["node:*"], metafile: true, logLevel: "silent" });
  return { scriptPath, inputs: Object.keys(r.metafile.inputs), dispose: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
