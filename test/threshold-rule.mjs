// Threshold-rule setup (#227), without a browser: validation follows the
// metric direction and the #221 hysteresis rule, the preview sentence says
// what the rule does, rule chips use the #221 words (pinned here, and checked
// against worker/lib/alert-state.js whenever that module is in the tree), and
// the client offers no metric of its own.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const F = require("./fixtures/threshold-rules/build.cjs").build(path.join(root, "assets/fixtures/research"));
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const src = fs.readFileSync(path.join(root, "assets/js/threshold-rule.js"), "utf8");
const sb = { window: {} };
vm.createContext(sb);
vm.runInContext(src, sb);
const R = sb.window.DefiThresholdRule;
const [sev, liq, cov] = F.metrics.asset;

// ── #221 vocabulary ──────────────────────────────────────────────────────
const PINNED = { STATE: ["armed", "breached", "cleared"], COVERAGE: ["ok", "gap", "lost"] };
const mod = path.join(root, "worker/lib/alert-state.js");
if (fs.existsSync(mod)) {
  const m = await import(pathToFileURL(mod).href);
  check("pinned #221 words equal worker/lib/alert-state.js", JSON.stringify(Object.values(m.STATE)) === JSON.stringify(PINNED.STATE) && JSON.stringify(Object.values(m.COVERAGE)) === JSON.stringify(PINNED.COVERAGE),
    { STATE: m.STATE, COVERAGE: m.COVERAGE });
} else {
  console.log("SKIP  worker/lib/alert-state.js not in this tree (PR #298); using the pinned #221 words");
}
check("client knows exactly the #221 condition states", PINNED.STATE.every((s) => new RegExp('\\b' + s + ': "').test(src)), null);
check("fixture rules use only #221 states and coverage words", F.rules.every((r) => PINNED.STATE.includes(r.state) && PINNED.COVERAGE.includes(r.coverage)), null);

// ── Validation ───────────────────────────────────────────────────────────
const ok = (r, m) => R.validate(r, m).ok, errs = (r, m) => R.validate(r, m).errors;
check("above: trigger 60, clear 55 is valid", ok({ comparator: "above", trigger: "60", clear: "55" }, sev), errs({ comparator: "above", trigger: "60", clear: "55" }, sev));
check("above: clear above trigger is refused, naming the trigger", /at or below the trigger \(60 \/100\)/.test(errs({ comparator: "above", trigger: "60", clear: "65" }, sev).clear || ""), errs({ comparator: "above", trigger: "60", clear: "65" }, sev));
check("below: clear below trigger is refused", /at or above the trigger/.test(errs({ comparator: "below", trigger: "80", clear: "75" }, cov).clear || ""), null);
check("below: clear equal to trigger is allowed (pre-#221 behaviour)", ok({ comparator: "below", trigger: "80", clear: "80" }, cov), null);
check("comparator not offered by the metric is refused", /Choose above/.test(errs({ comparator: "below", trigger: "60", clear: "60" }, sev).comparator || ""), null);
check("missing trigger and clear are both reported", errs({ comparator: "above", trigger: "", clear: "" }, sev).trigger && errs({ comparator: "above", trigger: "", clear: "" }, sev).clear, null);
check("out-of-range trigger names the range and unit", /from 0 to 100 \/100/.test(errs({ comparator: "above", trigger: "120", clear: "100" }, sev).trigger || ""), null);
check("dwell must be a whole number of checks", errs({ comparator: "above", trigger: "60", clear: "55", dwell: "1.5" }, sev).dwell && ok({ comparator: "above", trigger: "60", clear: "55", dwell: "3" }, sev), null);
check("no metric → metric error", errs({}, null).metric, null);

// ── Preview ──────────────────────────────────────────────────────────────
const p = R.preview({ comparator: "above", trigger: "60", clear: "55", dwell: "2", channels: ["ch_email"], notify_coverage_loss: true }, sev, "Aurelia", F.channels);
check("preview: subject, metric, comparator, levels with unit, dwell, coverage, channel", p === "Alert me when overall risk severity of Aurelia goes above 60 /100 for 2 consecutive checks, and again only after it is back at or below 55 /100. Also tell me if data for it stops arriving. Send to Email (verified).", p);
const p2 = R.preview({ comparator: "below", trigger: "80", clear: "85", channels: [], notify_coverage_loss: false }, cov, "Aurelia", F.channels);
check("preview: no channel says nothing will be delivered; % unit", /below 80%, .* at or above 85%\. No channel chosen: the rule will be recorded but nothing will be delivered\./.test(p2), p2);
check("preview: empty while invalid", R.preview({ comparator: "above", trigger: "60", clear: "65" }, sev, "A", F.channels) === "", null);

// ── Rule chips ───────────────────────────────────────────────────────────
const chip = (id) => R.chip(F.rules.find((r) => r.id === id));
check("chip: armed", chip("rule_armed").text === "Armed", chip("rule_armed"));
check("chip: breached", chip("rule_breached").text === "Breached", chip("rule_breached"));
check("chip: coverage lost reads No data with since and reason, never a condition", /^No data since 2026-12-01 00:00 UTC \(override_withholding\)$/.test(chip("rule_nodata").text) && chip("rule_nodata").state === "unavailable", chip("rule_nodata"));
check("chip: paused wins over state", chip("rule_paused").text === "Paused", chip("rule_paused"));
check("chip: never evaluated", chip("rule_new").text === "Not evaluated yet", chip("rule_new"));

// ── Client rules ─────────────────────────────────────────────────────────
check("no metric is hard-coded in the client (options come from the catalogue)", !/rating\.value|market_liquidity|"coverage"\s*:/.test(src), null);
check("calls only /api/v1/alerts… with the session, no key", [...src.matchAll(/"(\/api\/[^"]*)"/g)].every((m) => m[1].startsWith("/api/v1/alerts")) && /credentials: "include"/.test(src) && !/x-api-key/i.test(src), null);
check("replay is labelled as past data, not a prediction", /Replay of past data, not a prediction/.test(src) && /Past values do not tell you what will happen next/.test(src), null);
check("no claim of prediction or advice beyond the negations", !(src.replace(/not a prediction|not advice or forecasts|do not tell you what will happen next/g, "").match(/\b(predict|forecast|guarantee|recommend)/i)), null);
check("fixture: portfolio has no live metric (the 'metric unavailable' state)", F.metrics.portfolio.length === 0, null);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
