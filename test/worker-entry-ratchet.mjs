/* Size ratchet for worker/index.js (#532).
 *
 * The entry file should shrink to entry points, CORS and response
 * finalisation, dispatch and the scheduled branch. Until it does, this suite
 * stops it from growing: the last entry of docs/worker-entry-ratchet.json is
 * the limit for line count and top-level function count. Lowering the figures
 * is always allowed; a rise needs a history entry with a reason and a ref.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

export function measure(src) {
  const lines = src.endsWith("\n") ? src.split("\n").length - 1 : src.split("\n").length;
  const functions = (src.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$]/gm) || []).length
    + (src.match(/^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/gm) || []).length;
  return { lines, functions };
}

export function judge(ledger, now) {
  const problems = [];
  const h = Array.isArray(ledger?.history) ? ledger.history : [];
  if (!h.length) return { ok: false, problems: ["history-empty"] };
  h.forEach((e, i) => {
    if (!Number.isInteger(e.lines) || !Number.isInteger(e.functions)) problems.push(`entry-${i}-figures`);
    if (!e.reason || !/#\d+/.test(e.ref ?? "")) problems.push(`entry-${i}-unexplained`);
  });
  const limit = h[h.length - 1];
  if (now.lines > limit.lines) problems.push(`lines-grew:${limit.lines}->${now.lines}`);
  if (now.functions > limit.functions) problems.push(`functions-grew:${limit.functions}->${now.functions}`);
  return { ok: problems.length === 0, problems, limit, slack: { lines: limit.lines - now.lines, functions: limit.functions - now.functions } };
}

const ledger = JSON.parse(fs.readFileSync(path.join(root, "docs/worker-entry-ratchet.json"), "utf8"));
const src = fs.readFileSync(path.join(root, ledger.file), "utf8");
const now = measure(src);
const r = judge(ledger, now);

check(`${ledger.file}: ${now.lines} lines and ${now.functions} top-level functions are within the recorded limit`, r.ok, r.problems);
if (r.ok && (r.slack.lines > 0 || r.slack.functions > 0))
  console.log(`NOTE  the file is ${r.slack.lines} lines and ${r.slack.functions} functions under the limit; lower the last entry of docs/worker-entry-ratchet.json`);

// Fixtures: the ratchet must catch growth and accept shrinkage.
const base = { history: [{ lines: now.lines, functions: now.functions, reason: "fixture", ref: "#532" }] };
const added = measure(src + "\nfunction extraHelper() { return 1; }\n");
check("fixture: adding a function to the entry file fails the ratchet", !judge(base, added).ok && judge(base, added).problems.some((p) => p.startsWith("functions-grew")), judge(base, added));
const arrow = measure(src + "\nconst extraArrow = async (x) => x;\n");
check("fixture: adding a top-level arrow function fails the ratchet", judge(base, arrow).problems.some((p) => p.startsWith("functions-grew")), judge(base, arrow));
const longer = measure(src + "\n// one more line\n");
check("fixture: adding a line fails the ratchet", judge(base, longer).problems.some((p) => p.startsWith("lines-grew")), judge(base, longer));
const shorter = { lines: now.lines - 10, functions: now.functions - 1 };
check("fixture: a smaller file passes", judge(base, shorter).ok, judge(base, shorter));
const raised = { history: [...base.history, { lines: now.lines + 5, functions: now.functions, reason: "route added before extraction", ref: "#685" }] };
check("fixture: an explained rise (reason and ref) is accepted", judge(raised, longer).ok, judge(raised, longer));
const silent = { history: [...base.history, { lines: now.lines + 5, functions: now.functions }] };
check("fixture: an unexplained rise is rejected", !judge(silent, longer).ok && judge(silent, longer).problems.includes("entry-1-unexplained"), judge(silent, longer));
check("fixture: an empty ledger is rejected", !judge({ history: [] }, now).ok);

const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} worker-entry-ratchet checks passed`);
process.exit(passed === results.length ? 0 : 1);
