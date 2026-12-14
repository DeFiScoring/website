// #530 spike: one documented command that reproduces the JavaScript figures
// and compares them with the Python figures.
//   node validation/spikes/toolchain/compare.mjs                      (Python side read from py-results.json)
//   SPIKE_PYTHON=.venv/bin/python node validation/spikes/toolchain/compare.mjs   (re-runs the Python side)
// Offline. SYNTHETIC DATA ONLY. Agreement tolerance is to be set after
// baseline measurement; the spike records the observed differences only.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { jsFit } from "./js-fit.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);

export function pyResults() {
  if (process.env.SPIKE_PYTHON) {
    const p = spawnSync(process.env.SPIKE_PYTHON, ["-I", path.join(dir, "py_fit.py")], { encoding: "utf8" });
    if (p.status !== 0) throw new Error(p.stderr);
    return { source: "live", ...JSON.parse(p.stdout) };
  }
  return { source: "recorded py-results.json", ...JSON.parse(fs.readFileSync(path.join(dir, "py-results.json"), "utf8")) };
}

export function compare(js, py) {
  const q = ["omega", "alpha", "beta", "persistence", "sigma_next"];
  return {
    hand_sample_sd: { js: js.hand_sample_sd, py: py.hand_sample_sd, expected: Math.sqrt(0.00037), rel_diff: rel(js.hand_sample_sd, py.hand_sample_sd) },
    sample_sd_rel_diff: rel(js.sample_sd, py.sample_sd),
    hist_var99_rel_diff: rel(js.hist_var99, py.hist_var99),
    garch_rel_diff: Object.fromEntries(q.map((k) => [k, rel(js.garch[k], py.garch[k])])),
    neg_loglik_abs_diff: Math.abs(js.garch.neg_loglik_gauss - py.garch.neg_loglik_gauss),
    note: "Differences in the GARCH fit come from the variance initialisation (JS: mean r²; arch: backcast) and the optimiser (Nelder–Mead vs SLSQP).",
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const js = jsFit(), py = pyResults();
  console.log(JSON.stringify({ js, py, agreement: compare(js, py) }, null, 2));
}
