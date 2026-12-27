// Portfolio import preview (#224, data #229): assets/js/portfolio-import.js
// against real parseImportFile / validateImport outputs recorded from PR #426
// (test/fixtures/portfolio-import/recorded.json).
//
// Checks: quantities shown byte for byte; an unrecognised contract is kept
// and said; duplicates flagged on both rows; a symbol needs a choice even
// with one candidate, and "leave out" is offered; confirming is blocked until
// every choice and merge is made; the merged lot is the exact decimal sum;
// every refusal says nothing was imported and names rows and problems; every
// code the Worker modules can send has words, and one without them gets a
// general sentence while only the console names it.
import { readFileSync } from "node:fs";
import { DEFAULT_LIMITS, parseImportFile, validateImport } from "../worker/lib/portfolio-import.js";
import { IMPORT_LIMITS } from "../worker/handlers/portfolio-v1.js";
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
const warned = [];
const sb = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } } };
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
{
  const one = structuredClone(C.clean.result);
  one.positions = one.positions.slice(0, 1);
  one.provenance.rows = one.provenance.positions = 1;
  const s = text(I.preview(one, L, none));
  ok("summary: one row is \"1 row read\"", /\b1 row read: 1 position recognised or kept\./.test(s), s.slice(0, 200));
}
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
ok("rows that go in: the chosen row counts, an undecided or left-out one does not", I.rowsIn(m, none) === 4 && I.rowsIn(m, { choices: { 3: "" }, merge: {} }) === 4 &&
  I.rowsIn(m, { choices: { 3: "ast_stab1" }, merge: {} }) === 5 && I.rowsIn(C.clean.result, none) === C.clean.result.positions.length);
ok("clean file has nothing to decide", I.blockers(C.clean.result, none).length === 0 && !/data-section="decisions"/.test(cl));
ok("decisions are kept on redraw", /value="ast_stabb1" checked/.test(I.preview(m, L, { choices: { 3: "ast_stabb1" }, merge: { ast_stab1: true } })) && /value="ast_stab1" checked/.test(I.preview(m, L, { choices: {}, merge: { ast_stab1: true } })));

// Exact sums.
ok("addDec: exact, mixed scales, trailing zeros trimmed", I.addDec(["1000", "0.25"]) === "1000.25" && I.addDec(["0.1", "0.2"]) === "0.3" && I.addDec(["123456789.123456789123456789", "1"]) === "123456790.123456789123456789" && I.addDec(["1.50", "2.50"]) === "4");

// Refusals.
const ir = text(I.refusal({ status: 400, body: C.invalid_row.result }));
ok("invalid rows: nothing imported, each row, column and problem", /Nothing was imported\. 4 rows need fixing/.test(ir) && /1 quantity Quantity is negative/.test(ir) && /2 quantity Quantity is not a plain number\. Write it with digits only and a point for decimals, such as 1234\.5/.test(ir) && /3 asset_id No asset id, contract or symbol/.test(ir) && /4 contract Contract is not a valid address/.test(ir), ir);
ok("unsupported chain: named per row", / This chain is not supported yet$/.test(text(I.refusal({ status: 422, body: C.unsupported_chain.result }))));
ok("invalid format: unknown columns listed with the allowed ones", /Unknown column: ticker\. Allowed: asset_id/.test(text(I.refusal({ status: 400, body: C.invalid_format.result }))));
ok("too large: the limit in KB, and what to do", /The limit is 512 KB\. Nothing was imported\. Split it into smaller files and import them one after another\./.test(text(I.refusal({ status: 413, body: C.file_too_large.result }))));
ok("too large: only the limit the service names is stated", /too large\. The limit is 200 rows\. Nothing/.test(text(I.refusal({ status: 413, body: { ok: false, error: "file_too_large", max_rows: 200, rows: 201 } }))) &&
  text(I.refusal({ status: 413, body: { ok: false, error: "payload_too_large" } })) === "The file is too large. Nothing was imported. Split it into smaller files and import them one after another.");
ok("other errors are not mistaken for refusals", I.refusal({ status: 500, body: { error: "server_error" } }) === null &&
  I.refusal({ status: 503, body: { ok: false, error: "store_unavailable" } }) === null && I.refusal({ status: 404, body: { data: { error: { code: "not_found" } }, status: "error" } }) === null);

// Codes. The rows and files below make the parser send each one it has.
const source = (f) => readFileSync(path.join(ROOT, "worker", f), "utf8");
const parser = source("lib/portfolio-import.js"), route = source("handlers/portfolio-v1.js"), store = source("lib/portfolio-store-d1.js");
const resolver = { byId: () => null, byContract: () => null, bySymbol: () => [] };
const check = (input, format) => { const r = parseImportFile(input, { format }); return r.ok ? validateImport(r.rows, { source_id: "src_1", chains: ["ethereum"], resolver }) : r; };
const ADDR = "0x" + "11".repeat(20);
const bad = check(JSON.stringify([7, { asset_id: "ast_a" }, { asset_id: "ast_a", quantity: 5 }, { asset_id: "ast_a", quantity: "1", label: 3 }, { asset_id: "AUR", quantity: "1" }, { quantity: "-1" }, { asset_id: "ast_a", quantity: "1e3", as_of: "June" },
  { contract: ADDR, quantity: "1" }, { chain: "solana", contract: "0x12", quantity: "1" }]), "json");
const wide = check("asset_id,quantity\nast_a,1,mine\n", "csv");
const comma = check('asset_id,quantity,label\nast_a,"1,5",\nast_a,1,5,mine\nast_a,"1,234.5",\nast_a,1,234,567.5,mine\nast_a,1.5,mine\nast_a,1,mine,5\n', "csv");
ok("a comma in a quantity: its row and the quantity column, also when it split the cell; other surplus values are not called that",
  JSON.stringify(comma.rows.map((r) => [r.row, r.field, r.code])) === JSON.stringify([[1, "quantity", "has_comma"], [2, "quantity", "has_comma"], [3, "quantity", "has_comma"], [4, "quantity", "has_comma"], [6, "row", "too_many_cells"]]), comma);
const left = check("asset_id,quantity,label\nast_a,1,234.5\nast_a,1,5\nast_a,1.5,7\nast_a,2,12th\nast_a,2,\n", "csv");
ok("a comma in a quantity whose rest took the place of a label that was left out",
  JSON.stringify(left.rows.map((r) => [r.row, r.field, r.code])) === JSON.stringify([[1, "quantity", "has_comma"], [2, "quantity", "has_comma"]]), left);
const commaText = text(I.refusal({ status: 400, body: comma }));
ok("a comma in a quantity: the form that works is shown, and which row is row 1", (commaText.match(/quantity Quantity has a comma in it\. Write it with a point for decimals and nothing between thousands, such as 1234\.5/g) || []).length === 4 &&
  /Row 1 is the first position\. The line with the column names and empty lines are not counted\./.test(commaText), commaText);
const semi = text(I.refusal({ status: 400, body: check("symbol;quantity\nUNI;1,5\n", "csv") }));
ok("columns separated by semicolons: said, with the form that works", semi === "The file could not be read. Its columns are separated by semicolons. Separate them with commas, and write quantities with a point for decimals, such as 1234.5. Nothing was imported.", semi);
ok("the number the messages show is one the service takes", (() => { const r = check("asset_id,quantity\nast_a,1234.5\n", "csv"); return r.ok && r.positions[0].quantity === "1234.5"; })());
const sent = new Set([...bad.rows, ...wide.rows, ...comma.rows].map((r) => r.code));
const inSource = [...parser.matchAll(/rowErr\("\w+", (?:[^"\n]*? \? )?"([a-z0-9_]+)"(?: : "([a-z0-9_]+)")?|_shape(?: =|:) "([a-z_]+)"|rowErr\(k, "([a-z_]+)"\)/g)].flatMap((x) => x.slice(1)).filter(Boolean);
ok("codes: the rows above make the parser send every code it has", inSource.length >= 12 && inSource.every((c) => sent.has(c)), [...new Set(inSource)].filter((c) => !sent.has(c)));
warned.length = 0;
const problems = [...bad.rows, ...wide.rows, ...comma.rows.slice(0, 1)].map((x) => text(I.refusal({ status: 400, body: { ok: false, error: "invalid_row", rows: [x] } })).split("Problem ")[1]);
ok("codes: every row problem is a phrase with a capital, none printed as a code", !warned.length && problems.every((p) => /^\d+ (Whole row|[a-z_]+) [A-Z]/.test(p) && ![...sent].some((c) => /_/.test(c) && p.includes(c)) && !/cannot be used/.test(p)), problems);
ok("codes: a number that is not text is explained for the quantity only", problems.some((p) => /^3 quantity Quantity must be written as text so no digits are lost$/.test(p)) && problems.some((p) => /^4 label Must be written as text, in quotes$/.test(p)) && problems.some((p) => /^1 Whole row The row is not a set of named values$/.test(p)), problems);
const reasons = [...new Set([...parser.matchAll(/reason: "([a-z_]+)"/g)].map((x) => x[1]))];
const formats = reasons.map((reason) => text(I.refusal({ status: 400, body: { ok: false, error: "invalid_format", reason, columns: ["ticker"] } })));
ok("codes: every reason a file cannot be read is a sentence", reasons.length >= 8 && !warned.length && formats.every((f) => /^The file could not be read\. [A-Z].+\. Nothing was imported\.$/.test(f)) && new Set(formats).size === reasons.length, formats);
const refusals = [...new Set([...route.slice(route.indexOf("/* ---------- file imports")).split("async function importRun")[0].matchAll(/refuse\("([a-z_]+)"/g)].map((x) => x[1]).concat("secret_material_refused"))].filter((c) => c !== "invalid_request");
const why = refusals.map((error) => text(I.refusal({ status: error === "registry_unavailable" ? 503 : 409, body: { ok: false, error } }) || ""));
ok("codes: every refusal of the import route is a sentence that says nothing was imported", refusals.length >= 5 && !warned.length && why.every((w) => /^Nothing was imported\. [A-Z].+\.$/.test(w) && !/_/.test(w)) && new Set(why).size === refusals.length, [refusals, why]);
const confirmCodes = [...new Set([...(store.slice(store.indexOf("async confirmImport"), store.indexOf("async discardPreview")) + route.slice(route.indexOf("async function confirm("))).split("async function snapshots")[0].matchAll(/(?:fail|refuse)\("([a-z_]+)"/g)].map((x) => x[1]))].filter((c) => c !== "invalid_request");
const not = confirmCodes.concat("not_found").map((error) => text(I.notImported({ status: 409, body: { ok: false, error } })));
ok("codes: every reason a preview is not confirmed is a sentence", confirmCodes.length >= 3 && !warned.length && not.every((n) => /^Not imported\. [A-Z].+\.$/.test(n) && !/_/.test(n)), [confirmCodes, not]);
ok("no answer to a confirm is not called a failure: it may have been imported", [0, 500, 503].every((status) => /^We cannot tell whether this was imported\./.test(text(I.notImported({ status, body: {} })))));
const odd = text(I.refusal({ status: 400, body: { ok: false, error: "invalid_row", rows: [{ row: 1, field: "quantity", code: "new_rule" }] } }) + I.refusal({ status: 400, body: { ok: false, error: "invalid_format", reason: "new_format" } }) +
  I.refusal({ status: 409, body: { ok: false, error: "new_refusal" } }) + I.notImported({ status: 409, body: { ok: false, error: "new_conflict" } }));
ok("a code without words gets a true general sentence, named in the console only", / This value cannot be used/.test(odd) && /in a form we can read/.test(odd) && /could not use this request/.test(odd) && /did not accept it/.test(odd) && !/new_|new (rule|format|refusal|conflict)/.test(odd) &&
  ["new_rule", "new_format", "new_refusal", "new_conflict"].every((c) => warned.some((w) => w.endsWith(c))), [odd, warned]);
ok("client limits equal the route's, which are inside the parser's own: size and rows", I.MAX_BYTES === IMPORT_LIMITS.max_bytes && I.MAX_ROWS === IMPORT_LIMITS.max_rows && I.MAX_BYTES <= DEFAULT_LIMITS.max_bytes && I.MAX_ROWS <= DEFAULT_LIMITS.max_rows, [I.MAX_BYTES, I.MAX_ROWS, IMPORT_LIMITS]);
const shell = readFileSync(path.join(ROOT, "research/portfolio/import/index.html"), "utf8");
ok("the form states the route's limits before a file is chosen, also to a screen reader on the file field", shell.includes(`At most ${IMPORT_LIMITS.max_rows} rows and ${IMPORT_LIMITS.max_bytes / 1024} KB at a time.`) && /id="pi-file"[^>]*aria-describedby="pi-paste-hint"/.test(shell));
ok("the page promises only what the service does: a preview is stored, a holding is not", /INSERT INTO portfolio_import_runs \([^)]*preview_json/.test(store) && /add nothing to your portfolio until you confirm/.test(shell) && !/keep nothing|is kept/.test(shell));

const x = JSON.parse(JSON.stringify(m)); x.positions[0].label = "<img src=x onerror=1>"; x.needs_choice[0].symbol = '"><script>1</script>';
const escapedPreview = I.preview(x, L, none);
ok("escaping", ["<img", "<script"].every((markup) => !escapedPreview.includes(markup)) && escapedPreview.includes("&lt;script&gt;"));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
