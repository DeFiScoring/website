// Review pack for the look-through graph (#749): the pack states the frozen
// portfolio without its answers, and the comparison keeps every difference.
// The filled-in forms here are test data, not reviews.
// Standalone: node test/lookthrough-review-pack.mjs
import { readFileSync } from "node:fs";
import { readForm, compareForms, COLUMNS, HOLDINGS } from "../scripts/validation/lookthrough-review.mjs";

const results = [];
function check(name, cond, detail) { results.push(!!cond); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600))); }
const file = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const DIR = "docs/validation/lookthrough-review/";
const pack = file(DIR + "review-pack.md"), blank = file(DIR + "mapping-form.csv");
const rev = JSON.parse(file("test/fixtures/lookthrough-graph/portfolio.json")).revisions[0];

/* the pack */
const rows = pack.split("\n").filter((l) => /^\| `ast_/.test(l)).map((l) => l.split("|").map((x) => x.trim()));
const printed = rows.map(([, name, quantity, price]) => [/`(ast_\w+)`/.exec(name)[1], quantity, price, /owed/.test(name) ? "debt" : /collateral/.test(name) ? "collateral" : ""].join());
const frozen = rev.holdings.map((h) => [h.asset_id, h.quantity, h.unit_value, h.kind === "debt" ? "debt" : h.collateral ? "collateral" : ""].join());
check("the pack prints exactly the frozen holdings", JSON.stringify(printed) === JSON.stringify(frozen), [printed, frozen]);
check("every holding has a fact or is the base asset", [...new Set(rev.holdings.map((h) => h.asset_id))].every((a) => a === "ast_eth" || pack.includes(`- **\`${a}\`:**`)));
check("the form starts from the same holdings, with nothing filled in", blank.split("\n")[0] === COLUMNS.join() && blank.trim().split("\n").slice(1).every((l, i) => l === HOLDINGS[i] + ",".repeat(8)) && [...new Set(rev.holdings.map((h) => h.asset_id))].sort().join() === [...HOLDINGS].sort().join());
check("the pack does not say how a link was judged", !/clm_|synthetic-|verified:|assume_backed/.test(pack) && !/ast_xrep[^\n]*disputed/.test(pack));

/* the comparison */
const head = COLUMNS.join() + "\n";
const one = head + ["ast_wrapeth,ast_eth,backing,verified,1,,,,", "ast_vshare,ast_usdc,conversion,verified,1.0512345,,0.001,,", "ast_usdc,custodian,custody,verified,,,,,\"named, by the issuer\"", "ast_xrep,ast_usdc,backing,verified,1,,,,"].join("\n");
const two = head + ["ast_vshare,ast_usdc,conversion,verified,1.05123450,1,0.0010,0,", "ast_wrapeth,ast_eth,backing,verified,1.0,,0,,", "ast_xrep,ast_usdc,backing,disputed,1,0.5,,60,half is not confirmed", "ast_usdc,custodian,custody,verified,,,,,"].join("\r\n");
const N = ["reviewer-1", "reviewer-2"], c = compareForms(one, two, N);
check("differences are kept with both answers; order, trailing zeros and empty defaults are not differences",
  c.ok && c.disagreements.map((d) => d.kind).sort().join() === "differs_share,differs_state" && c.disagreements.every((d) => d.link === "ast_xrep>ast_usdc:backing") && c.unresolved_differs.length === 1 && c.unresolved_differs[0]["reviewer-2"] === "60" && !c.agree, c);
check("the same total left open on different holdings is a difference", !compareForms(head + "ast_xrep,,,,,,,60,", head + "ast_vshare,,,,,,,60,", N).agree);
check("two equal forms agree, and are never called an independent review", compareForms(one, one, N).agree && compareForms(one, one, N).identical_files && [c, compareForms(one, one, N)].every((x) => /^not_confirmed/.test(x.review_status)));
check("a blank form is refused: it is not agreement", !compareForms(blank, blank, N).ok && readForm(blank, "x").problems[0].problem === "the form is empty");
const bad = { "an unknown holding": "ast_nope,ast_eth,backing,verified,1,,,,", "an unknown kind": "ast_xrep,ast_usdc,looks_like,verified,1,,,,", "a value link to a service": "ast_xrep,custodian,backing,verified,1,,,,",
  "no rate": "ast_xrep,ast_usdc,backing,verified,,,,,", "a rate on a dependency": "ast_usdc,custodian,custody,verified,1,,,,", "a share above 1": "ast_xrep,ast_usdc,backing,verified,1,1.5,,,",
  "a negative amount": "ast_xrep,,,,,,,-1,", "no state": "ast_xrep,ast_usdc,backing,,1,,,,", "a link to itself": "ast_eth,ast_eth,backing,verified,1,,,,", "a missing cell": "ast_xrep,ast_usdc,backing,verified,1", "a note alone": "ast_xrep,,,,,,,,unsure" };
const passed = Object.entries(bad).filter(([, l]) => { const r = readForm(head + l, "x"); return r.ok || r.problems[0].line !== 2; }).map(([k]) => k);
check(`${Object.keys(bad).length} kinds of unusable row are refused, each with its line`, !passed.length, passed);
check("a link listed twice is refused", !readForm(one + "\nast_xrep,ast_usdc,backing,disputed,1,,,,", "x").ok);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
