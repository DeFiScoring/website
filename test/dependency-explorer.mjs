// test/dependency-explorer.mjs — the #518 explorer renderer on real library answers.
// Writes nothing unless UPDATE_GOLDEN=1: then it refreshes answers.golden.json, which
// test/dependency-explorer-a11y.cjs serves from a stubbed API.
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IDS, NOW, KNOWN, buildView } from "./fixtures/dependency-view/graph.mjs";
import { answerDependencies, answerShared, checkDependencyResponse } from "../worker/lib/dependency-view.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const { A1, A2, FEED, C1, C2, C3, ISS, Y1, NONE, AB } = IDS;
const ctx = { buildView, known: KNOWN, now: NOW };

/* ---------- answers (the browser test serves these) ---------- */
const answers = {
  computed: answerDependencies(C1, { depth: "3", as_of: "2026-12-01" }, ctx),
  depth_limit: answerDependencies(C1, { depth: "1", as_of: "2026-12-01" }, ctx),
  partial: answerDependencies(A2, { depth: "1", as_of: "2026-12-01" }, ctx),
  both: answerDependencies(C2, { direction: "both", depth: "2", as_of: "2026-12-01" }, ctx),
  cycle: answerDependencies(Y1, { depth: "4", as_of: "2026-12-01" }, ctx),
  dependents: answerDependencies(FEED, { direction: "up", as_of: "2026-12-01" }, { ...ctx, caps: { [A1]: { value: "1000.5", unit: "USD" } } }),
  none: answerDependencies(NONE, { direction: "both", as_of: "2026-12-01" }, ctx),
  unknown: answerDependencies("ast_zz9", {}, ctx),
  bad_depth: answerDependencies(C1, { depth: "9" }, ctx),
  stale: answerDependencies(AB, {}, { ...ctx, freshness: { recorded_at: NOW - 3 * 86400000, stale: true } }),
  shared: answerShared({ subjects: `${A1},${A2}`, as_of: "2026-12-01" }, ctx),
  shared_none: answerShared({ subjects: `${AB},${NONE}`, as_of: "2026-12-01" }, ctx),
};
const GOLDEN = path.join(ROOT, "test/fixtures/dependency-view/answers.golden.json");
const text = JSON.stringify(answers, null, 1) + "\n";
if (process.env.UPDATE_GOLDEN === "1") writeFileSync(GOLDEN, text);
ok("golden answers match the library byte for byte (UPDATE_GOLDEN=1 to refresh)", readFileSync(GOLDEN, "utf8") === text);
ok("every 200 answer is a v1 envelope whose data passes the response schema",
  Object.values(answers).filter((a) => a.http === 200).every((a) => a.body.meta && a.body.links && checkDependencyResponse(a.body.data).length === 0));
ok("answer statuses: 404 unknown, 400 bad depth, the rest 200",
  answers.unknown.http === 404 && answers.bad_depth.http === 400 && Object.entries(answers).filter(([k]) => !["unknown", "bad_depth"].includes(k)).every(([, a]) => a.http === 200));

/* ---------- renderer ---------- */
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/data-table.js"), "utf8"), sandbox);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/dependency-explorer.js"), "utf8"), sandbox);
const X = sandbox.window.DefiDependencies;
ok("DefiDependencies is exposed without a document", !!X && typeof X.render === "function" && typeof X.renderShared === "function");
const strip = (h) => h.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const R = (k) => X.render(answers[k].body.data);

const c = R("computed");
ok("render is pure", c === X.render(JSON.parse(JSON.stringify(answers.computed.body.data))));
ok("fixed copy first", strip(c).trim().startsWith("Dependencies recorded as of 2026-12-01. Absence of an edge means none is recorded, not that none exists."), strip(c).slice(0, 140));
ok("nested list and table both present", /data-view="list"/.test(c) && /data-view="table"/.test(c));
ok("nested list follows the chain C1 → C2 → C3 → issuer",
  /data-edge="wraps:ast_c1&gt;ast_c2"[\s\S]*data-edge="receipt_of:ast_c2&gt;ast_c3"[\s\S]*data-edge="issued_by:ast_c3&gt;ent_ssr1"/.test(c));
const rows = (h) => (h.match(/<tr data-edge=/g) || []).length;
ok("table has one row per returned edge", rows(c) === answers.computed.body.data.edges.length && rows(c) === 3);
ok("every table row shows its source and as-of date",
  answers.computed.body.data.edges.every((e) => c.includes(e.source) && c.includes(e.as_of.slice(0, 10))));
const cells = (h) => h.match(/<t[dh](?= )[^>]*>|<td>|<th>/g).filter((t) => !/scope="col"/.test(t));
ok("every body cell carries a data-label for the stacked layout at narrow widths",
  [c, X.renderShared(answers.shared.body.data)].every((h) => cells(h).every((t) => /data-label="[^"]+"/.test(t))), cells(c).filter((t) => !/data-label/.test(t)));
ok("table is in a keyboard-reachable scroll region", /class="dt-scroll" role="region" tabindex="0"/.test(c));
ok("depth limit note names the next depth", /More edges lie beyond depth 1\. Raise the depth \(up to 4\)/.test(strip(R("depth_limit"))));
const p = R("partial");
ok("partial: disputed edge listed and flagged, with the reason", /data-flag="disputed"/.test(p) && /data-reason="disputed_edges"/.test(p) && /data-dx-state="partial"/.test(p));
const b = R("both");
ok("both directions: two nested lists", /data-direction="down"/.test(b) && /<div class="dx-tree" data-view="list" data-direction="up"/.test(b));
const cy = R("cycle");
ok("cycle shown and broken, closing edge flagged", /Cycle shown and broken: prt_y1 → prt_y2 → prt_y1/.test(strip(cy)) && /data-flag="cycle"/.test(cy));
ok("cycle: nested list does not repeat past the loop", (cy.match(/<li /g) || []).length === 2);
const d = R("dependents");
ok("dependents: counts section headed Counts, with the not-a-rating sentence",
  /<h2 id="dx-counts-h">Counts<\/h2>/.test(d) && /They are not a rating, a probability or a loss\./.test(strip(d)));
ok("dependent value: sum shown with the left-out member counted", /1000\.5 USD/.test(d) && /1 dependent without published capitalization left out/.test(strip(d)));
const none = R("none");
ok("none recorded: says absence is not absence of dependency, no table", /That does not mean it has none\./.test(strip(none)) && !/data-view="table"/.test(none));
ok("historical note on an as_of in the past", /data-note="historical"/.test(c) && /Historical view: edges in force on 2026-12-01/.test(strip(c)));
ok("stale note when the registry is behind its budget", /data-note="stale"/.test(R("stale")));
const sh = X.renderShared(answers.shared.body.data);
ok("shared: the feed once, two members, a path per member",
  (sh.match(/data-shared=/g) || []).length === 1 && /data-shared="dep_feed1"/.test(sh) && /ast_a1 .*priced by .*dep_feed1/.test(strip(sh)) && /ast_a2 .*priced by .*dep_feed1/.test(strip(sh)));
ok("shared none: says absence is not absence", /does not mean they share none/.test(strip(X.renderShared(answers.shared_none.body.data))));
ok("reversed and typed edges are labelled", X.kindText({ kind: "depends_on", dependency_type: "upstream_protocol" }) === "depends on (upstream protocol)");

/* ---------- claims: no rating, probability or loss language ---------- */
const all = [...["computed", "depth_limit", "partial", "both", "cycle", "dependents", "none", "stale"].map(R), sh].map(strip).join(" ")
  .replace(/They are not a rating, a probability or a loss\./g, "").replace(/Counts are counts, not a rating\./g, "");
ok("claims: no score, rating, probability, risk level, safe/unsafe or loss wording",
  !/\b(score|rating|rated|probability|likely|likelihood|risky|safe|unsafe|loss|losses|critical node|centrality|rank)\b/i.test(all), all.match(/\b(score|rating|probability|risky|safe|loss|rank)\b/i));
const page = readFileSync(path.join(ROOT, "research/dependencies/index.html"), "utf8");
// Drop HTML comments completely, including an unclosed comment, so a leftover "<!--" cannot hide claim-class words.
function withoutHtmlComments(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf("<!--", i);
    if (start < 0) { out += s.slice(i); break; }
    out += s.slice(i, start);
    const end = s.indexOf("-->", start + 4);
    i = end < 0 ? s.length : end + 3;
  }
  return out;
}
ok("claims: the page copy states counts are not a rating and computes nothing",
  /Counts are counts, not a rating\./.test(page) && !/\b(probability|risky|safe|loss)\b/i.test(withoutHtmlComments(page)));
ok("no browser storage in the explorer", !/localStorage|sessionStorage|indexedDB|document\.cookie/.test(readFileSync(path.join(ROOT, "assets/js/dependency-explorer.js"), "utf8")));

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
