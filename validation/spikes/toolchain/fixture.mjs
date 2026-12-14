// Writes the spike fixture: 2000 synthetic GARCH(1,1) returns (ω=2e-6,
// α=0.08, β=0.90, seed 101) plus a five-value series whose sample standard
// deviation is checkable by hand. SYNTHETIC DATA ONLY.
//   node validation/spikes/toolchain/fixture.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { simulate } from "../../../scripts/validation/tail-risk.mjs";

export const PLANTED = { omega: 2e-6, alpha: 0.08, beta: 0.9, n: 2000, seed: 101 };
// Hand check: mean = 0.002; deviations .008 -.022 .028 -.012 -.002; squares sum = 0.00148;
// variance = 0.00148 / 4 = 0.00037; sd = 0.019235384...
export const HAND = { returns: [0.01, -0.02, 0.03, -0.01, 0], sample_sd: Math.sqrt(0.00037) };

const dir = path.dirname(fileURLToPath(import.meta.url));
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = simulate({ kind: "garch", omega: PLANTED.omega, alpha: PLANTED.alpha, beta: PLANTED.beta }, PLANTED.n, PLANTED.seed);
  fs.writeFileSync(path.join(dir, "returns.json"), JSON.stringify({ synthetic: true, planted: PLANTED, returns: r.map((x) => +x.toPrecision(15)), hand: HAND }) + "\n");
  console.log("wrote returns.json");
}
