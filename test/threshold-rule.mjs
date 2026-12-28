// Threshold-rule setup (#227), without a browser: validation follows the
// metric direction and the #221 hysteresis rule, the preview sentence says
// what the rule does, rule chips use the #221 words (pinned here, and checked
// against worker/lib/alert-state.js whenever that module is in the tree), every
// reason a check without data can give has words here, and the client offers no
// metric of its own.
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
const warned = [];
const sb = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } } };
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
check("preview: without a channel it names none and claims no delivery; % unit", / goes below 80%, .* at or above 85%\.$/.test(p2) && !/send|deliver/i.test(p2), p2);
const three = [{ id: "a", kind: "email", label: "Work", verified: true }, { id: "b", kind: "telegram", label: null, verified: true }, { id: "c", kind: "webhook", label: "", verified: true }, { id: "d", kind: "pager", label: null, verified: true }];
const p3 = R.preview({ comparator: "above", trigger: "60", clear: "55", channels: ["a", "b", "c"] }, sev, "Aurelia", three);
check("preview: several channels read as a list, one without a label goes by its kind", / Send to Work, Telegram and Webhook\.$/.test(p3) && R.channelName(three[3]) === "Unnamed channel", p3);
check("preview: empty while invalid", R.preview({ comparator: "above", trigger: "60", clear: "65" }, sev, "A", F.channels) === "", null);

// ── Channels ────────────────────────────────────────────────────────────
const rulesLib = await import(pathToFileURL(path.join(root, "worker/lib/alert-rules-v1.js")).href);
const many = { comparator: "above", trigger: "60", clear: "55", channels: ["a", "b", "c", "d"] };
check("checks in a row: the most is the service's own limit, and one more is refused before sending", R.MAX_CHECKS === rulesLib.MAX_DWELL_TICKS && R.validate({ ...many, channels: [], dwell: "96" }, sev).ok &&
  R.validate({ ...many, channels: [], dwell: "97" }, sev).errors.dwell === "Enter a whole number of checks from 0 to 96.", [R.MAX_CHECKS, rulesLib.MAX_DWELL_TICKS]);
check("channels: the most one rule takes is the service's own limit, and one more is refused before sending", R.MAX_CHANNELS === rulesLib.MAX_CHANNELS && R.validate(many, sev).errors.channels === "Choose at most 3 channels." &&
  R.validate({ ...many, channels: ["a", "b", "c"] }, sev).ok, [R.MAX_CHANNELS, rulesLib.MAX_CHANNELS]);

// ── Rule chips ───────────────────────────────────────────────────────────
const chip = (id) => R.chip(F.rules.find((r) => r.id === id));
check("chip: armed", chip("rule_armed").text === "Armed", chip("rule_armed"));
check("chip: breached", chip("rule_breached").text === "Breached", chip("rule_breached"));
check("chip: coverage lost reads No data with since, never a condition; the reason is a sentence of its own", chip("rule_nodata").text === "No data since 2026-12-01 00:00 UTC" &&
  chip("rule_nodata").why === "Withheld by a reviewer" && chip("rule_nodata").state === "unavailable", chip("rule_nodata"));
if (fs.existsSync(mod)) {
  const none = (d, h = 0) => ({ at: Date.UTC(2026, 5, d, h), status: "unavailable", reason: "price_feed_stale" });
  const { memory } = (await import(pathToFileURL(mod).href)).replay(rulesLib.toEvaluatorRule({ id: "r", comparator: "above", trigger: 60, clear: 55 }), [none(1, 12), none(2)]);
  check("chip: the evaluator keeps its times as milliseconds; they read as a date", typeof memory.gap_since === "number" && R.chip({ status: "active", ...memory }).text === "No data since 2026-06-01 12:00 UTC", [memory, R.chip({ status: "active", ...memory })]);
}
check("chip: paused wins over state", chip("rule_paused").text === "Paused", chip("rule_paused"));
check("chip: never evaluated", chip("rule_new").text === "Not evaluated yet", chip("rule_new"));
check("chip: only a rule without data gives a reason; the others explain the rule's own state", ["rule_armed", "rule_breached", "rule_paused", "rule_new"].every((id) => chip(id).why === undefined && /rule/.test(chip(id).title)),
  ["rule_armed", "rule_breached", "rule_paused", "rule_new"].map(chip));

const own = ["rule_armed", "rule_breached"].map((id) => R.chipHtml(F.rules.find((r) => r.id === id)));
check("chip: a rule's own condition is its word alone; the symbols of the shared labels stand for the state of a figure", /^<span class="defi-state-badge defi-state-badge--neutral" data-state="armed" title="[^"<>]*rule[^"<>]*">Armed<\/span>$/.test(own[0]) &&
  /^<span class="defi-state-badge defi-state-badge--warn" data-state="breached" title="[^"<>]*rule[^"<>]*">Breached<\/span>$/.test(own[1]), own);

// ── Reasons in words ─────────────────────────────────────────────────────
// Everything last_reason can hold: the abstention codes, a published item's or
// dimension's state, the codes the observation builders write, the data-status
// words the state machine falls back to, and the fixture's own.
const GENERAL = "The last check found no usable value";
const why = (code) => R.chip({ status: "active", coverage: "gap", last_reason: code }).why;
const bands = await import(pathToFileURL(path.join(root, "worker/lib/asset-bands.js")).href);
const observers = fs.readFileSync(path.join(root, "worker/lib/alert-rules-v1.js"), "utf8");
const written = [...observers.matchAll(/value: null, reason: [^}\n]*?"([a-z_]+)"/g)].map((m) => m[1]);
const gaps = fs.existsSync(mod) ? (await import(pathToFileURL(mod).href)).GAP_STATUSES : [];
// `rated` and `assessed` reach it only without a figure, and `unknown_state` says itself that the cause is not known.
const codes = [...new Set([...bands.REASON_CODES, ...bands.STATES, ...bands.DIMENSION_STATES, ...written, ...gaps, ...F.rules.map((r) => r.last_reason).filter(Boolean)])]
  .filter((c) => !["rated", "assessed", "unknown_state"].includes(c));
check("reasons: the observation codes are read from the evaluator", ["item_missing", "dimension_missing", "coverage_not_evaluated", "watchlist_empty", "no_usable_member", "not_rated"].every((c) => written.includes(c)), written);
check("reasons: every code the server can give has a sentence of its own", codes.length >= 25 && codes.every((c) => why(c) && why(c) !== GENERAL && !/_|\.$/.test(why(c)) && /^[A-Z]/.test(why(c))), codes.filter((c) => !why(c) || why(c) === GENERAL || /_/.test(why(c))));
check("reasons: a stale price feed is said as such", why("price_feed_stale") === "The price feed is stale", why("price_feed_stale"));
warned.length = 0;
check("reasons: a code without words gives a true general sentence, and only the console names it, once",
  why("some_new_code") === GENERAL && why("some_new_code") === GENERAL && why("constructor") === GENERAL && why(null) === GENERAL && warned.filter((w) => /some_new_code/.test(w)).length === 1, [why("some_new_code"), warned]);

// ── Wallet alerts, listed with the rules ─────────────────────────────────
const strip = (h) => h.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const kinds = [...(fs.readFileSync(path.join(root, "worker/handlers/alerts.js"), "utf8").match(/VALID_KINDS = new Set\(\[([^\]]*)\]/) || ["", ""])[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
const row = (o) => R.walletRow({ ...rulesLib.legacyRuleView({ id: "rul_1", wallet_address: "0x" + "22".repeat(20), kind: "health_factor", params_json: '{"threshold":1.5,"direction":"below"}', channels_json: "[]", is_active: 1 }), ...o });
check("wallet alert: every kind the service takes has a word", kinds.length === 6 && kinds.every((k) => { const t = strip(row({ metric: "wallet." + k, metric_label: k, comparator: null, trigger: null })); return !/Alert|_/.test(t.split(" Pause or ")[0]); }), kinds);
const score = (params) => strip(row(rulesLib.legacyRuleView({ id: "rul_2", wallet_address: "0x" + "22".repeat(20), kind: "score_change", params_json: JSON.stringify(params), is_active: 1 }))).split(" · ")[1].split(" Pause or ")[0];
check("wallet alert: a score alert is called a drop or a rise only when it is limited to one", [{ delta: 30, direction: "down" }, { delta: 30, direction: "up" }, { delta: 30, direction: "either" }, { delta: 30 }].map(score).join() === "Score drop,Score rise,Score change,Score change",
  [{ direction: "down" }, { direction: "up" }, {}].map(score));
check("wallet alert: a kind without a word is an alert, its code is not shown", /^Wallet 0x2222…2222 · Alert Pause or delete it/.test(strip(row({ metric_label: "new_kind", comparator: null }))) && /· Alert /.test(strip(row({ metric_label: "constructor", comparator: null }))), row({ metric_label: "new_kind" }));
check("wallet alert: id, wallet and level are escaped", !/<(img|script|b)\b/.test(row({ id: '"><img src=x>', subject_id: "<script>1</script>", trigger: "<b>1</b>" })) && /&lt;script&gt;/.test(row({ subject_id: "<script>1</script>" })), row({ id: '"><img src=x>' }));

const where = [["email", "a…@example.test", "Email a…\u2060@example.test"], ["telegram", "…6789", "Telegram …6789"], ["webhook", "https://hooks.example.test/…", "Webhook hooks.example.test"], ["webhook", null, "Webhook"]];
check("channels: without a label, the kind and the masked destination; a label comes first", where.every(([kind, destination_masked, name]) => R.channelName({ kind, label: null, destination_masked }) === name) &&
  R.channelName({ kind: "email", label: "Work", destination_masked: "a…@example.test" }) === "Work", where.map(([kind, destination_masked]) => R.channelName({ kind, destination_masked })));

// ── Replay, from the service's own answer ────────────────────────────────
const past = (values) => rulesLib.dryRun({ subject_type: "asset", metric: "rating.value", comparator: "above", trigger: 60, clear: 55, dwell: null, notify_coverage_loss: true },
  values.map((v, i) => ({ at: Date.UTC(2026, 5, i + 1), state: v == null ? { state: "withheld", reasons: ["override_withholding"] } : { state: "rated", overall: { severity: v } } })));
const told = (b, checks) => { const r = R.replay(b, sev, checks); return [r.said, strip(r.html).replace("Replay of past data, not a prediction ", "").replace(" Past values do not tell you what will happen next.", "")]; };
const says = (name, got, said, text) => check(name, got[0] === said && got[1] === text, got);
check("replay: the service's `changes` counts moves of the value, not firings", past([10, 20, 30, 62, 58, 50, 40]).changes === 6, past([10, 20, 30, 62, 58, 50, 40]).changes);
says("replay: a value that moves six times and crosses once fired once", told(past([10, 20, 30, 62, 58, 50, 40])), "Replay finished: this rule would have fired once.",
  "From 2026-06-01 to 2026-06-07 (7 published snapshots), this rule would have fired once. 2026-06-04: fired at 62 /100 2026-06-06: cleared at 50 /100");
says("replay: two firings", told(past([62, 40, 70])), "Replay finished: this rule would have fired 2 times.",
  "From 2026-06-01 to 2026-06-03 (3 published snapshots), this rule would have fired 2 times. 2026-06-01: fired at 62 /100 2026-06-02: cleared at 40 /100 2026-06-03: fired at 70 /100");
says("replay: never past the trigger: not fired; with checks in a row, what counts as one", told(past([10, 59]), "3"), "Replay finished: this rule would not have fired.",
  "From 2026-06-01 to 2026-06-02 (2 published snapshots), this rule would not have fired. Each snapshot counts as one check.");
says("replay: snapshots without a value are counted apart, the gap is told in words", told(past([10, null, null, 30])), "Replay finished: this rule would not have fired.",
  "From 2026-06-01 to 2026-06-04 (4 published snapshots), this rule would not have fired. 2 of the snapshots have no usable value for this metric, so the rule could not be checked on them. 2026-06-03: data stopped arriving 2026-06-04: data arriving again");
const blind = told(past([null, null])), one = told(past([null]));
check("replay: no value at all: not checked, never \"not fired\"", blind[0] === "Replay finished: there is no past value to check." && /^None of the 2 published snapshots from 2026-06-01 to 2026-06-02 has a usable value for this metric, so the rule could not be checked\./.test(blind[1]) && !/fired/.test(blind.join()), blind);
says("replay: one snapshot without a value", one, "Replay finished: there is no past value to check.", "The one published snapshot, of 2026-06-01, has no usable value for this metric, so the rule could not be checked.");
const each = rulesLib.DRY_RUN_EVENT_TYPES.map((type) => told({ from: "2026-06-01", to: "2026-06-02", snapshots: 2, events: [{ at: "2026-06-02", type, value: null }] })[1]);
check("replay: every event the service lists has words, without a level it did not give", each.length === 4 && each.every((t) => !/_|cannot name| at |—/.test(t)), each);
const odd = R.replay({ from: "<b>1</b>", to: "2026-06-02", snapshots: 2, events: [{ at: "<img src=x>", type: "constructor", value: "<i>1</i>" }] }, sev).html;
check("replay: an unknown event shows no code, and the answer is escaped", /an event this page cannot name/.test(odd) && !/constructor|<(b|img|i)\b/.test(odd), odd);

// ── Client rules ─────────────────────────────────────────────────────────
check("no metric is hard-coded in the client (options come from the catalogue)", !/rating\.value|market_liquidity|"coverage"\s*:/.test(src), null);
check("calls only /api/v1/alerts…, and the watchlists to know whether they are there, with the session, no key", [...src.matchAll(/"(\/api\/[^"]*)"/g)].every((m) => m[1].startsWith("/api/v1/alerts") || m[1] === "/api/v1/watchlists/assets") && (src.match(/"\/api\/v1\/watchlists/g) || []).length === 1 && /api\("GET", "", null, "\/api\/v1\/watchlists\/assets"\)/.test(src) && /credentials: "include"/.test(src) && !/x-api-key/i.test(src), null);
check("replay is labelled as past data, not a prediction", /Replay of past data, not a prediction/.test(src) && /Past values do not tell you what will happen next/.test(src), null);
check("no claim of prediction or advice beyond the negations", !(src.replace(/not a prediction|not advice or forecasts|do not tell you what will happen next/g, "").match(/\b(predict|forecast|guarantee|recommend)/i)), null);
check("fixture: portfolio has no live metric (the 'metric unavailable' state)", F.metrics.portfolio.length === 0, null);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
