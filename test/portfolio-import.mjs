// Portfolio import preview (#224, data #229): assets/js/portfolio-import.js
// against real parseImportFile / validateImport outputs recorded from PR #426
// (test/fixtures/portfolio-import/recorded.json).
//
// Checks: quantities shown byte for byte; an unrecognised contract is kept
// and said; duplicates flagged on both rows; a symbol needs a choice even
// with one candidate, and "leave out" is offered; confirming is blocked until
// every choice and merge is made; the merged lot is the exact decimal sum;
// every refusal says nothing was imported and names rows and problems.
import { readFileSync } from "node:fs";
import { DEFAULT_LIMITS } from "../worker/lib/portfolio-import.js";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const F = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/portfolio-import/recorded.json"), "utf8"));
const C = F.cases;
const sb = { window: {} };
vm.createContext(sb);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/portfolio-import.js"), "utf8"), sb);
const I = sb.window.DefiPortfolioImport;
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ").trim();
const L = Object.fromEntries(F.assets.map((a) => [a.asset_id, a.label]));
const none = { choices: {}, merge: {} };

ok("fixture: recorded cases present with the contract's statuses", C.clean.result.ok && C.mixed.result.ok && C.invalid_row.result.http === 400 &&
  C.unsupported_chain.result.http === 422 && C.invalid_format.result.http === 400 && C.file_too_large.result.http === 413);

const m = C.mixed.result, h = I.preview(m, L, none), t = text(h);
ok("summary: rows, positions, choices, duplicates and unknown counted", /5 rows read: 4 positions recognised or kept, 1 needs your choice, 1 asset on more than one row, 1 unrecognised contract\./.test(t), t.slice(0, 300));
ok("summary: file fingerprint shown", h.includes(m.provenance.file_sha256));
ok("quantities shown exactly as read", m.positions.every((p) => h.includes(`data-quantity="${p.quantity}"`)));
const cl = I.preview(C.clean.result, L, none);
ok("high-precision quantity survives untouched", cl.includes(">123456789.123456789123456789<"));
ok("unrecognised contract kept and said, not dropped", /<tr data-row="4" data-unknown/.test(h) && /Unrecognised contract: kept without an asset/.test(t));
ok("duplicates flagged on both rows", /data-row="1" data-duplicate="ast_stab1"/.test(h) && /data-row="2" data-duplicate="ast_stab1"/.test(h) && /Same asset as row 2/.test(t) && /Same asset as row 1/.test(t));
ok("needs choice: every candidate plus leave-out, none preselected", /data-needs-choice="3"/.test(h) && (h.match(/name="choice-3"/g) || []).length === 3 && !/name="choice-3"[^>]*checked/.test(h));
ok("merge: exact decimal sum of the two lots", /data-merged="1000\.25"/.test(h));
const one = JSON.parse(JSON.stringify(m)); one.needs_choice[0].candidates = one.needs_choice[0].candidates.slice(0, 1);
ok("one candidate is still asked, with the reason", /we ask rather than guess/.test(I.preview(one, L, none)) && !/checked/.test(I.preview(one, L, none).match(/<fieldset[\s\S]*?<\/fieldset>/)[0]));

// Blockers.
ok("blocked until the choice and the merge are made", I.blockers(m, none).length === 2);
ok("still blocked with only the choice", I.blockers(m, { choices: { 3: "ast_stab1" }, merge: {} }).length === 1);
ok("leave-out counts as a decision", I.blockers(m, { choices: { 3: "" }, merge: { ast_stab1: true } }).length === 0);
ok("clean file has nothing to decide", I.blockers(C.clean.result, none).length === 0 && !/data-section="decisions"/.test(cl));
ok("decisions are kept on redraw", /value="ast_stabb1" checked/.test(I.preview(m, L, { choices: { 3: "ast_stabb1" }, merge: { ast_stab1: true } })) && /value="ast_stab1" checked/.test(I.preview(m, L, { choices: {}, merge: { ast_stab1: true } })));

// Exact sums.
ok("addDec: exact, mixed scales, trailing zeros trimmed", I.addDec(["1000", "0.25"]) === "1000.25" && I.addDec(["0.1", "0.2"]) === "0.3" && I.addDec(["123456789.123456789123456789", "1"]) === "123456790.123456789123456789" && I.addDec(["1.50", "2.50"]) === "4");

// Refusals.
const ir = text(I.refusal({ status: 400, body: C.invalid_row.result }));
ok("invalid rows: nothing imported, each row, column and problem", /Nothing was imported\. 4 rows need fixing/.test(ir) && /1 quantity quantity is negative/.test(ir) && /2 quantity quantity is not a plain decimal/.test(ir) && /3 asset_id no asset id, contract or symbol/.test(ir) && /4 contract contract is not a valid address/.test(ir), ir);
ok("unsupported chain: named per row", /this chain is not supported yet/.test(text(I.refusal({ status: 422, body: C.unsupported_chain.result }))));
ok("invalid format: unknown columns listed with the allowed ones", /Unknown column: ticker\. Allowed: asset_id/.test(text(I.refusal({ status: 400, body: C.invalid_format.result }))));
ok("too large: the limit in KB", /The limit is 512 KB\. Nothing was imported\./.test(text(I.refusal({ status: 413, body: C.file_too_large.result }))));
ok("other errors are not mistaken for refusals", I.refusal({ status: 500, body: { error: "server_error" } }) === null);
ok("client limit equals the contract's default", I.MAX_BYTES === C.file_too_large.result.max_bytes);
ok("client limits equal the service's: size and rows", I.MAX_BYTES === DEFAULT_LIMITS.max_bytes && I.MAX_ROWS === DEFAULT_LIMITS.max_rows);

const x = JSON.parse(JSON.stringify(m)); x.positions[0].label = "<img src=x onerror=1>"; x.needs_choice[0].symbol = '"><script>1</script>';
const escapedPreview = I.preview(x, L, none);
ok("escaping", ["<img", "<script"].every((markup) => !escapedPreview.includes(markup)) && escapedPreview.includes("&lt;script&gt;"));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
