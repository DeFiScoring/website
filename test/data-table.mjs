/* Shared accessible table (#535): assets/js/data-table.js, pure parts.
 *
 * Fixture test/fixtures/data-table.json (synthetic, demo): a withheld row, an
 * unavailable cell, a duplicated ticker and 60 rows (more than one page).
 * Browser behaviour (keyboard, aria-sort, live region, 390px, 200% zoom,
 * sticky header, pinned column, timing) is in test/data-table-a11y.cjs.
 *
 *   node test/data-table.mjs
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}

const ctx = { URLSearchParams, JSON, Object, Array, String, Number, Math, Date, isNaN, isFinite };
ctx.globalThis = ctx;
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/state.js"), "utf8"), ctx, { filename: "state.js" });
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/data-table.js"), "utf8"), ctx, { filename: "data-table.js" });
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/table-money.js"), "utf8"), ctx, { filename: "table-money.js" });
const withoutControls = ctx.DefiTable.html({ id: "s", columns: [{ key: "a", label: "A" }], rows: [{ a: "x" }] });
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/data-table-controls.js"), "utf8"), ctx, { filename: "data-table-controls.js" });
const T = ctx.DefiTable;
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/data-table.json"), "utf8"));

const columns = [
  { key: "rank", label: "Rank", quantity: "count", sort: "number", serverSort: "rank",
    status: (r) => (r.withheld ? { state: "withheld", text: "Withheld", reason: "Pending review" } : null) },
  { key: "name", label: "Asset", rowHeader: true, sort: "text", cell: (r) => r.name + " · " + r.symbol },
  { key: "cap_usd", label: "Circulating cap (USD)", quantity: "usd", sort: "number" },
  { key: "severity", label: "Risk severity", quantity: "severity", sort: "number",
    status: (r) => (r.withheld ? { state: "withheld", text: "Withheld" } : null) },
  { key: "coverage", label: "Coverage", quantity: "percent", optional: true, sort: "number" },
];
const page = (n, extra = {}) => ({
  id: "t", caption: { title: "Demo cohort", asOf: FX.as_of, denominator: FX.rows.length },
  columns, rows: FX.rows.slice((n - 1) * 25, n * 25), rowKey: (r) => r.asset_id,
  paging: { page: n, pages: 3, total: FX.rows.length, href: (p) => "?page=" + p },
  features: { stickyHeader: true, pinFirst: true, density: true, chooser: true, download: true },
  download: { name: "demo-cohort", meta: { as_of: FX.as_of, filters: { class: "stablecoin" }, model_version: FX.model_version, snapshot_id: FX.snapshot_id, demo: true } },
  ...extra,
});
const rowsOf = (html) => [...html.matchAll(/<tr data-row="([^"]+)"/g)].map((m) => m[1]);

// ---- One formatter per quantity ---------------------------------------------------
check("usd keeps every decimal digit the API sent", T.fmt("4999999999.25", "usd") === "$4,999,999,999.25", T.fmt("4999999999.25", "usd"));
check("usd negative", T.fmt("-1234.5", "usd") === "−$1,234.50");
check("percent is a fraction", T.fmt(0.875, "percent") === "87.5%");
check("usd: one decimal gains the second, whole amounts and longer ones stay as sent", T.fmt("1234.5", "usd") === "$1,234.50" && T.fmt("5", "usd") === "$5" && T.fmt("0.0004", "usd") === "$0.0004" && T.fmt(1234.5, "usd") === "$1,234.50");
check("money: to the cent on the string, half away from zero, sign dropped at zero", T.fmt("1234567.005", "money") === "$1,234,567.01" && T.fmt("-88.012475", "money", "USD") === "−$88.01" && T.fmt("-0.004", "money") === "$0.00" && T.fmt("90071992547409931.115", "money") === "$90,071,992,547,409,931.12");
check("money: another currency is written after the figure", T.fmt("-12.5", "money", "EUR") === "−12.50 EUR");
check("usd and money write the same sign, grouping and cents for the same amount", ["1234.5", "-1234.56", "0.10"].every((v) => T.fmt(v, "usd") === T.fmt(v, "money")));
check("percent: one decimal, negative with a true minus", T.fmt("0.857832937887", "percent") === "85.8%" && T.fmt("1", "percent") === "100%" && T.fmt("0.0005", "percent") === "0.1%" && T.fmt(-0.125, "percent") === "−12.5%" && T.fmt("1234.5", "percent") === "123,450%");
check("a number with an exponent is still a number; text is not a figure", T.fmt(1e-7, "percent") === "0%" && T.fmt(1e-7, "money") === "$0.00" && T.fmt(true, "money") === null && ["usd", "money", "percent"].every((q) => T.fmt("n/a", q) === null));
check("percent: a negative that rounds to zero has no sign", T.fmt("-0.0001", "percent") === "0%");
check("severity is an integer", T.fmt(41.6, "severity") === "42");
check("count groups digits", T.fmt(1234567, "count") === "1,234,567");
check("missing is null for every quantity, never 0", ["usd", "percent", "severity", "count", "number"].every((q) => T.fmt(null, q) === null && T.fmt("", q) === null));
check("observed zero is shown as zero", T.fmt(0, "usd") === "$0" && T.fmt(0, "percent") === "0%");
const v = FX.rows[0].cap_usd;
const a = T.html({ ...page(1), id: "index" }), b = T.html({ ...page(1), id: "watch", features: {} }), c = T.html({ ...page(1), id: "compare", complete: true });
const capCell = (h) => (h.match(/data-label="Circulating cap \(USD\)" data-value="[^"]*">([^<]*)</) || [])[1];
check("same fixture value renders identically on three tables", capCell(a) === T.fmt(v, "usd") && capCell(a) === capCell(b) && capCell(b) === capCell(c), [capCell(a), capCell(b), capCell(c)]);

// ---- Caption, headers, status cells ---------------------------------------------------
const h1 = T.html(page(1));
check("caption carries title, as-of (UTC) and denominator", /<caption id="t-cap">Demo cohort · as of 2026-12-01 00:00 UTC · showing 25 of 60<\/caption>/.test(h1), h1.match(/<caption[^>]*>[^<]*/)?.[0]);
check("column headers are th scope=col; asset is th scope=row", /<th scope="col"/.test(h1) && /<th scope="row"[^>]*data-label="Asset"/.test(h1));
check("table sits in a focusable, labelled scroll region", /<div class="dt-scroll" role="region" tabindex="0" aria-labelledby="t-cap">/.test(h1));
check("withheld row shows a withheld status in rank and severity", (h1.match(/data-status="withheld"/g) || []).length === 2);
check("unavailable cell shows a status, not 0 or $0", /data-label="Circulating cap \(USD\)"><span class="defi-state-badge[^"]*" data-state="unavailable"/.test(h1) && !/\$0</.test(h1));
check("sticky header, pinned column and density are classes", /class="dt dt--comfortable dt--sticky dt--pin"/.test(h1) && /class="num dt-pin"|class="dt-pin"/.test(h1));

// ---- Paginated: never sorted or filtered in the browser ----------------------------------
const shuffled = page(1, { rows: [...FX.rows.slice(0, 25)].reverse() });
const order1 = rowsOf(T.html(shuffled, { sortKey: "cap_usd", sortDir: "ascending" }));
check("paginated table keeps API order even with a sort state", JSON.stringify(order1) === JSON.stringify(shuffled.rows.map((r) => r.asset_id)));
check("paginated: no sort control without a server sort", !/<th[^>]*data-col="cap_usd"[^>]*data-sort/.test(T.html(page(1))));
const srv = T.html(page(1, { sort: { key: "rank", dir: "descending", onSort() {} } }));
check("paginated: server-sortable column has a button and aria-sort from the API", /data-col="rank" data-sort="number" aria-sort="descending"><button type="button" class="dt-sort">/.test(srv), srv.match(/<th[^>]*data-col="rank"[^>]*>/)?.[0]);
check("paginated: other columns are not sortable", !/data-col="cap_usd" data-sort/.test(srv) && !/data-col="name" data-sort/.test(srv));

// ---- Complete: client sort, missing last both directions ------------------------------------
const full = { ...page(1), rows: FX.rows, paging: null, complete: true };
for (const dir of ["ascending", "descending"]) {
  const ord = T.order(full, { sortKey: "cap_usd", sortDir: dir });
  check(`complete ${dir}: missing cap sorts last`, ord[ord.length - 1].cap_usd === null, ord.slice(-2).map((r) => r.asset_id));
  const sev = T.order(full, { sortKey: "severity", sortDir: dir });
  check(`complete ${dir}: withheld severity sorts last`, sev[sev.length - 1].withheld === "pending_review");
  const vals = ord.filter((r) => r.cap_usd != null).map((r) => Number(r.cap_usd));
  check(`complete ${dir}: values in order`, vals.every((x, i) => i === 0 || (dir === "ascending" ? vals[i - 1] <= x : vals[i - 1] >= x)));
}
check("complete: every sortable column has a button", (T.html(full).match(/class="dt-sort"/g) || []).length === 5);
check("complete: aria-sort follows the reader's choice", /data-col="severity" data-sort="number" aria-sort="descending"/.test(T.html(full, { sortKey: "severity", sortDir: "descending" })));
check("ties keep API order", (() => { const r = [{ asset_id: "x", severity: 5, name: "x" }, { asset_id: "y", severity: 5, name: "y" }];
  return T.order({ ...full, rows: r }, { sortKey: "severity", sortDir: "descending" }).map((o) => o.asset_id).join() === "x,y"; })());

check("column attrs: unsafe names and event handlers are dropped, values escaped", (() => {
  const h = T.html({ ...page(1), columns: [columns[1], { key: "x", label: "X", attrs: { 'a" b': "1", onclick: "x()", "data-ok": '"><i>' } }] });
  return !/onclick|a" b|<i>/.test(h) && (h.match(/data-ok="&quot;&gt;&lt;i&gt;"/g) || []).length === 25; })());
check("column attrs land on every body cell", (() => { const h = T.html({ ...page(1), columns: [...columns.slice(0, 2), { key: "x", label: "X", attrs: { "data-hook": "" } }] });
  return (h.match(/data-hook=""/g) || []).length === 25; })());

// ---- Duplicate ticker stays distinguishable ------------------------------------------------------
const dupRows = rowsOf(h1).filter((id) => FX.rows.find((r) => r.asset_id === id).symbol === "USDX");
check("duplicate ticker: two rows, two identifiers", dupRows.length === 2 && dupRows[0] !== dupRows[1]);

// ---- Column chooser and density ----------------------------------------------------------------
check("chooser lists only optional columns", (h1.match(/data-col-toggle=/g) || []).length === 1 && /data-col-toggle="coverage" checked/.test(h1));
const hid = T.html(page(1), { cols: [] });
check("hiding coverage removes its column", !/data-col="coverage"/.test(hid) && /data-col="rank"/.test(hid));
check("row header cannot be hidden", /data-col="name"/.test(T.html(page(1), { cols: [] })));
check("density buttons expose aria-pressed", /data-density="compact" aria-pressed="false"/.test(h1) && /dt--compact/.test(T.html(page(1), { density: "compact" })));
const u = T.readUrl("?cols=coverage&density=compact");
check("URL state reads cols and density", u.density === "compact" && u.cols.join() === "coverage");
check("URL state ignores an unknown density", T.readUrl("?density=huge").density === "comfortable" && T.readUrl("").cols === null);
const p = T.writeUrl(new URLSearchParams("as_of=2026-12-01"), { cols: ["coverage"], density: "compact" });
check("URL state writes alongside screen params", p.toString() === "as_of=2026-12-01&cols=coverage&density=compact", p.toString());
check("default density leaves no parameter", T.writeUrl(new URLSearchParams(), { cols: null, density: "comfortable" }).toString() === "");

// ---- Paging controls driven by the API's page fields --------------------------------------------
check("paging: page 1 has no previous link and a next link", /aria-disabled="true">Previous page/.test(h1) && /rel="next" href="\?page=2"/.test(h1));
check("paging: shows page of pages and total", /Page 1 of 3 · 60 rows/.test(h1));
check("single page: no paging nav", !/dt-paging/.test(T.html({ ...page(1), paging: { page: 1, pages: 1 } })));

// ---- Empty, zero-match --------------------------------------------------------------------------
check("empty: sentence, no table", /data-state="empty">No assets yet\./.test(T.html({ ...page(1), rows: [], empty: "No assets yet." })) &&
  !/<table/.test(T.html({ ...page(1), rows: [] })));
check("zero-match is distinct from empty", /data-state="zero-match">No asset matches/.test(T.html({ ...page(1), rows: [], filtered: true, zeroMatch: "No asset matches these filters." })));

// ---- Download these rows -----------------------------------------------------------------------
const dl = T.download(page(1), { cols: [] });
const shown = rowsOf(T.html(page(1), { cols: [] }));
check("download rows equal displayed rows, in order", dl.rows.length === shown.length && dl.rows.every((r, i) => FX.rows.find((x) => x.asset_id === shown[i]).name === r.name) &&
  JSON.stringify(dl.rows.map((r) => r.rank)) === JSON.stringify(page(1).rows.map((r) => (r.withheld ? null : r.rank))));
check("download columns equal visible columns", dl.body.columns.map((c) => c.key).join() === "rank,name,cap_usd,severity", dl.body.columns.map((c) => c.key));
check("download carries as_of, filters, model version, snapshot id", dl.body.as_of === FX.as_of && dl.body.filters.class === "stablecoin" &&
  dl.body.model_version === FX.model_version && dl.body.snapshot_id === FX.snapshot_id);
check("download marks demo rows as demo (body and filename)", dl.body.demo === true && /-demo\.json$/.test(dl.filename), dl.filename);
check("download: withheld and missing are null with a status, never 0", dl.rows[3].rank === null && dl.rows[3].rank_status === "withheld" &&
  dl.rows[7].cap_usd === null && dl.rows[7].cap_usd_status === "unavailable");
check("download keeps the API's decimal string", dl.rows[0].cap_usd === FX.rows[0].cap_usd);
const dlSorted = T.download(full, { sortKey: "cap_usd", sortDir: "descending" });
check("download of a client-sorted complete table follows the displayed order", dlSorted.rows[dlSorted.rows.length - 1].cap_usd === null &&
  dlSorted.rows[0].cap_usd === FX.rows[0].cap_usd);
check("download of a page records page and total", dl.body.page.page === 1 && dl.body.page.total === 60);
check("download not live: demo false only when meta says so", T.download({ ...page(1), download: { meta: { demo: false } } }).body.demo === false);

// CodeQL js/xss-through-dom on #678: data-density (DOM text) reached the class attribute.
{
  const evil = '"><img src=x onerror=alert(1)>';
  const out = T.html({ ...page(1), className: 'a"b' }, { density: evil });
  check("density outside the two known values renders as comfortable and never reaches markup",
    !out.includes("<img") && !out.includes("onerror") && out.includes("dt--comfortable"), out.slice(0, 300));
  check("a spec class name is escaped in the table's class attribute", !out.includes('a"b') && out.includes("a&quot;b"));
  check("compact density still renders", T.html(page(1), { density: "compact" }).includes("dt--compact"));
}

// ---- Screens with their own layout (#535: index, comparison, watchlist, views, portfolio, incident) ----
{
  const plain = (o = {}) => T.html({ id: "p", className: "rs-table", plain: true, region: false, complete: true, caption: { text: "Own <words>" },
    columns: [{ key: "n", label: "Name", rowHeader: true }, { key: "v", label: "Value (USD)", dataLabel: "Value", quantity: "usd", attrs: (r) => (r.v === "1" ? { "data-first": "" } : null) }],
    rows: [{ n: "<b>a</b>", v: "1" }, { n: "z", v: null }], ...o });
  const h = plain();
  check("the base file renders a table without the controls file", /<table/.test(withoutControls) && !/dt-controls/.test(withoutControls));
  check("plain: the screen's class only, no dt styling and no scroll region", h.startsWith('<table class="rs-table" id="p">') && !/dt-scroll|dt--/.test(h), h.slice(0, 200));
  check("caption text is the screen's own, escaped", h.includes(">Own &lt;words&gt;</caption>"));
  check("header label and cell label can differ; per-row cell attributes", h.includes(">Value (USD)</th>") && h.includes('data-label="Value" data-first="">$1<'), h);
  const own = plain({ sortClass: "s", columns: [{ key: "n", label: "Name", rowHeader: true }, { key: "v", label: "Value (USD)", head: 'Value <span class="u">(USD)</span>', quantity: "usd", sort: "number" }] });
  check("a header with its own content keeps it inside the sort button; the cells keep the label",
    own.includes('<button type="button" class="s">Value <span class="u">(USD)</span></button></th>') && own.includes('data-label="Value (USD)"'), own);
  check("a plain table still escapes values and shows a status for a missing one", h.includes("&lt;b&gt;a&lt;/b&gt;") && /data-state="unavailable"/.test(h) && !/\$0/.test(h));
  const r = plain({ region: { className: "pf-scroll", label: 'A "label"' }, labelledBy: "h1", tableAttrs: { "data-x": "1", onclick: "evil()" } });
  check("a named region, and a table named by a heading instead of a caption", r.startsWith('<div class="pf-scroll" role="region" tabindex="0" aria-label="A &quot;label&quot;">') && r.includes('aria-labelledby="h1"') && !r.includes("<caption") && r.endsWith("</table></div>"), r.slice(0, 260));
  check("event-handler attributes are dropped", !r.includes("onclick") && r.includes('data-x="1"'));
  const f = plain({ foot: [{ n: "Total", v: "5" }, { note: "All <em>in</em>", attrs: { "data-note": "" } }], span: (x) => (x.v === null ? "Not <i>known</i>" : null) });
  check("footer: a row through the same columns, then a full-width note", /<tfoot><tr><th scope="row"[^>]*>Total<\/th><td[^>]*>\$5<\/td><\/tr><tr><td colspan="2" data-note="">All <em>in<\/em><\/td><\/tr><\/tfoot>/.test(f), f);
  check("a spanned row keeps its row header and one cell for the rest", /<th scope="row"[^>]*>z<\/th><td colspan="1">Not <i>known<\/i><\/td>/.test(f), f);
  const paged = (sort) => plain({ complete: false, sortClass: "rs-sort", sort, columns: [{ key: "n", label: "Name", rowHeader: true, sort: "text", serverSort: "name", headAttrs: { "data-key": "name" } }, { key: "v", label: "Value", sort: "number" }],
    rows: [{ n: "z", v: 2 }, { n: "a", v: 1 }] });
  const s = paged({ key: "name", dir: "descending", onSort() {} });
  check("plain paged table: API order kept, only the server-sorted column has a button, aria-sort from the request",
    s.indexOf(">z<") < s.indexOf(">a<") && (s.match(/<button/g) || []).length === 1 && s.includes('data-key="name" data-sort="text" aria-sort="descending"><button type="button" class="rs-sort">Name</button>'), s);
  const page$ = (p) => fs.readFileSync(path.join(root, "research", p, "index.html"), "utf8");
  const SCREENS = { ".": "research-index", compare: "research-compare", watchlists: "asset-watchlist-page", views: "views-list", portfolio: "portfolio-analysis", "review/incident": "reviewer-incident" };
  for (const [p, js] of Object.entries(SCREENS)) {
    const src = fs.readFileSync(path.join(root, "assets/js", js + ".js"), "utf8"), html = page$(p);
    check(`${js}: rendered through DefiTable, which its page loads first`, /DefiTable\.html\(/.test(src) && !/<table\b/.test(src)
      && html.indexOf("/data-table.js") > 0 && html.indexOf("/data-table.js") < html.indexOf(`/${js}.js`));
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
