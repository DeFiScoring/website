// JavaScript side of the #530 spike: GARCH(1,1) Gaussian QMLE (the #511
// reference implementation), sample sd and historical 99% VaR on the fixture.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fitGarch11, std, varEs } from "../../../scripts/validation/tail-risk.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
export function jsFit() {
  const fx = JSON.parse(fs.readFileSync(path.join(dir, "returns.json"), "utf8"));
  const r = fx.returns;
  const t0 = performance.now();
  const g = fitGarch11(r);
  const ms = performance.now() - t0;
  return {
    toolchain: `node ${process.versions.node}`,
    hand_sample_sd: std(fx.hand.returns),
    sample_sd: std(r),
    hist_var99: varEs(r.map((x) => -x), 0.99).var,
    garch: g.ok ? { omega: g.params.omega, alpha: g.params.alpha, beta: g.params.beta, persistence: g.params.persistence, sigma_next: g.next, neg_loglik_gauss: g.nll + 0.5 * r.length * Math.log(2 * Math.PI) } : { failed: g.reason },
    fit_ms: +ms.toFixed(1),
    peak_rss_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(jsFit(), null, 2));
