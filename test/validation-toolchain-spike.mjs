// #530 toolchain spike: the JavaScript figures reproduce, agree with the
// recorded Python figures on the hand-checkable value, the lockfile checker
// refuses unpinned or unhashed entries, no Python is in a request path, and
// the decision record stays a proposal that claims no accuracy advantage.
// SYNTHETIC DATA ONLY; Python is not run here.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { jsFit } from "../validation/spikes/toolchain/js-fit.mjs";
import { compare } from "../validation/spikes/toolchain/compare.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const spike = path.join(root, "validation/spikes/toolchain");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
}

/** Problems in a pip requirements lock: every entry pinned with == and at least one sha256 hash. */
export function lockProblems(text) {
  const p = [];
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const spec = line.split(/\s+--hash=/)[0];
    if (!/^[A-Za-z0-9_.-]+==[A-Za-z0-9_.+!-]+$/.test(spec)) p.push(`line ${i + 1}: not pinned with ==`);
    if (!/--hash=sha256:[0-9a-f]{64}/.test(line)) p.push(`line ${i + 1}: no sha256 hash`);
  }
  return p;
}

const js = jsFit();
const recorded = JSON.parse(fs.readFileSync(path.join(spike, "js-results.json"), "utf8"));
const py = JSON.parse(fs.readFileSync(path.join(spike, "py-results.json"), "utf8"));
const det = { ...js }; delete det.fit_ms; delete det.peak_rss_mb; delete det.toolchain;

check("hand-checkable value: sample sd of [0.01,-0.02,0.03,-0.01,0] = √0.00037 in JS", Math.abs(js.hand_sample_sd - Math.sqrt(0.00037)) < 1e-15, js.hand_sample_sd);
check("hand-checkable value: the recorded Python figure is identical", py.hand_sample_sd === js.hand_sample_sd, py.hand_sample_sd);
check("the spike reproduces its recorded JavaScript figures exactly (deterministic fields)", JSON.stringify(det) === JSON.stringify(recorded), { det, recorded });
check("JS fit time and peak memory are measured", js.fit_ms >= 0 && js.peak_rss_mb > 0);
const a = compare(js, py);
check("agreement is recorded for every GARCH quantity, the sample sd and the historical VaR",
  Object.keys(a.garch_rel_diff).length === 5 && Number.isFinite(a.sample_sd_rel_diff) && Number.isFinite(a.hist_var99_rel_diff), a);
console.log(`NOTE  observed agreement (tolerance pending baseline measurement): GARCH max rel diff ${Math.max(...Object.values(a.garch_rel_diff)).toExponential(2)}, −loglik abs diff ${a.neg_loglik_abs_diff.toFixed(4)}, sd rel diff ${a.sample_sd_rel_diff.toExponential(1)}`);

const lock = fs.readFileSync(path.join(spike, "requirements.lock"), "utf8");
check("spike lockfile: every entry pinned with == and hashed", lockProblems(lock).length === 0, lockProblems(lock));
check("fixture: a lockfile with an unpinned entry fails", lockProblems("numpy>=2.0 --hash=sha256:" + "a".repeat(64)).length === 1);
check("fixture: a lockfile entry without a hash fails", lockProblems("numpy==2.1.3").length === 1);

// No Python in the Worker or a request path (static).
{
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n");
  const pyInRuntime = tracked.filter((f) => /\.py$/.test(f) && /^(worker|functions-src|functions)\//.test(f));
  const refs = tracked.filter((f) => /^(worker|functions-src)\/.*\.(js|mjs|ts)$/.test(f)).filter((f) => /\.py\b|python/i.test(read(f)));
  const wr = /\.py\b|python/i.test(read("wrangler.jsonc"));
  check("no Python file under worker/ or functions, and no runtime module or wrangler config refers to Python", !pyInRuntime.length && !refs.length && !wr, { pyInRuntime, refs, wr });
  const wf = tracked.filter((f) => f.startsWith(".github/workflows/")).filter((f) => /setup-python|pip install|python3? -m pip/.test(read(f)));
  check("no workflow installs Python (Python is not admitted: decision (A), 2026-12-19)", wf.length === 0, wf);
}

// Decision record.
{
  const rec = read("docs/models/toolchain-decision.md");
  check("decision record: status is 'accepted' with a date and the deciding role, and names option (A)", /^Status: accepted \(\d{4}-\d{2}-\d{2}, designated owner\)/m.test(rec) && /\*\*Decision:\*\* option \(A\)/.test(rec));
  check("decision record: refresh_scores.py is gone and its JavaScript replacement exists (#530 follow-up)", !fs.existsSync(path.join(root, "scripts/refresh_scores.py")) && fs.existsSync(path.join(root, "scripts/refresh-scores.mjs")));
  check("decision record: states each option with a disposition", ["(A)", "(B)", "(C)"].every((o) => rec.includes(o)) && /deferred/i.test(rec));
  check("decision record: attaches the spike figures", rec.includes("validation/spikes/toolchain/compare.mjs") && /fit time/i.test(rec) && /licen[cs]e/i.test(rec));
  check("decision record: makes no claim that either toolchain is more accurate", !/\bmore accurate\b(?! risk estimates\b)|\bbetter estimates\b|\bsuperior accuracy\b/i.test(rec.replace(/no claim[^.]*\./gi, "")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
