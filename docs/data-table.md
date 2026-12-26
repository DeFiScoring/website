# Shared accessible table (#535)

`assets/js/data-table.js` exposes `window.DefiTable`, the one table module for research and workflow screens: markup, formatting, status cells, ordering rules and paging.
`assets/js/data-table-controls.js` adds `mount()`, `download()` and the URL state for tables with sort buttons, density, a column chooser or a download. Load it after the first file, and only on a page that mounts a table (today the asset page).
Chart data equivalents stay in `assets/js/chart-table.js` (#137). Styles are in `assets/css/research.css` under `.dt*`.

## Use

```js
var t = DefiTable.mount(host, {
  id: "rs-table", caption: { title: "Fungible assets", asOf: snap.as_of, denominator: snap.universe_count },
  columns: [
    { key: "rank", label: "Rank", quantity: "count", sort: "number", serverSort: "rank",
      status: function (r) { return r.rank == null ? { state: "insufficient", text: "Unranked", reason: r.reason } : null; } },
    { key: "name", label: "Asset", rowHeader: true, sort: "text", cell: function (r) { return esc(r.name); } },
    { key: "cap_usd", label: "Circulating cap (USD)", quantity: "usd" },
    { key: "coverage", label: "Coverage", quantity: "percent", optional: true },
  ],
  rows: answer.rows,                       // API order
  complete: false,                         // one page of a larger answer
  sort: { key: q.sort, dir: q.dir, onSort: function (key, dir) { /* change ?sort= and refetch */ } },
  paging: { page: q.page, pages: answer.pages, total: answer.total, href: function (p) { return hrefWith({ page: p }); } },
  features: { stickyHeader: true, pinFirst: true, density: true, chooser: true, download: true },
  download: { name: "fungible", meta: { as_of: snap.as_of, filters: q, model_version: snap.model_version, snapshot_id: snap.id, demo: answer.demo } },
  onState: function (s) { history.replaceState(null, "", "?" + DefiTable.writeUrl(new URLSearchParams(location.search), s)); },
}, DefiTable.readUrl(location.search));
```

`DefiTable.html(spec, state)` returns the same markup as a string, for tables with no controls. The asset evidence table uses it this way. A static string cannot wire buttons, so a table with sortable columns or features is mounted: the asset page writes `html()` into a placeholder (so the page is complete at once) and calls `mount()` on it right after `innerHTML`, which is how the dimensions table gets working sort buttons.

A column can put attributes on every body cell with `attrs` (the dimensions table keeps its `data-contribution` hook this way).

## Spec reference

```text
spec = {
  id: "rs-table",                    table id (controls derive ids from it)
  className: "rs-table",             extra table class
  plain: true,                       only className on the table, no dt styling (a screen with its own layout)
  region: { className, label },      the scroll region's class and accessible name (default: dt-scroll,
                                     named by the caption); false = no scroll region
  tableAttrs: { name: value },       extra attributes on the table
  labelledBy: "heading-id",          name the table by a heading; no caption is written
  caption: { title, asOf, denominator, note },   or { text } for a caption the screen words itself
  columns: [{
    key, label,
    quantity: "usd"|"money"|"percent"|"severity"|"count"|"number",  (formatted by fmt)
    unit,                            shown after "number" values
    value(row) -> raw value          defaults to row[key]; null = missing
    status(row) -> null | { state, text, reason }   a status cell instead of a value
    cell(row) -> html                custom cell body (escaped by the caller)
    rowHeader: true,                 <th scope="row">; always visible
    sort: "number"|"text",           sortable (client when complete, else server)
    serverSort: "rank",              API sort key; on a paged table only these sort
    optional: true,                  may be hidden by the column chooser
    hidden: true,                    hidden by default
    className,                       extra cell class ("num" is added for quantities)
    attrs: { name: value },          extra attributes on every body cell; or a function(row)
    head: html,                      header cell content, for a header with links or buttons; on a
                                     sortable column it stands inside the sort button (no links there)
    headAttrs: { name: value },      extra attributes on the header cell
    dataLabel: "Cap",                the cell's data-label when it differs from label
  }],
  rows: [...],                       in API order
  rowKey(row) -> string,             data-row attribute
  rowAttrs(row) -> { name: value },  extra <tr> attributes
  span(row) -> html | null,          one cell across all columns after the row header
  foot: [row | { note: html, attrs }],   footer rows through the same columns, or a full-width note
  sortClass: "rs-sort",              class of the sort buttons when plain
  complete: true,                    every row of the answer is loaded
  sort: { key, dir, onSort(key, dir) },   current (server) sort
  paging: { page, pages, total, href(page)? , onPage(page)? },
  features: { stickyHeader, pinFirst (pins the row-header column), density, chooser, download },
  empty: "No assets yet.",  zeroMatch: "No asset matches these filters.",
  filtered: true,                    zero rows means zero-match, not empty
  download: { name, meta: { as_of, filters, model_version, snapshot_id, demo } },
  onState(state)                     called after density/columns change
}
state = { cols: [keys] | null, density: "comfortable"|"compact", sortKey, sortDir }
```

The `html` values above are written as given: the screen escapes them. Every other value is escaped by the module.

## Rules

| Rule | Where enforced |
|---|---|
| One formatter per quantity: `fmt(v, "usd" \| "money" \| "percent" \| "severity" \| "count" \| "number", unit)`. See "Figures" below. Missing → `null` → a status cell, never `0`. | `test/data-table.mjs` ("same fixture value renders identically on three tables") |
| A paged table (`complete !== true`) is never sorted or filtered in the browser. Only columns with `serverSort` are sortable there, and they call the screen's `onSort`. | `test/data-table.mjs`, `test/data-table-a11y.cjs` ("shuffled API page renders as given") |
| A complete table sorts client-side. Missing, withheld and unavailable values go last in both directions, and ties keep API order. | both tests |
| The caption carries the title, as-of (UTC) and "showing N of denominator". Column headers are `th[scope=col]`, and the identifying column is `th[scope=row]`. | `test/data-table.mjs` |
| Sort uses `aria-sort` on the header and a real button. Density is buttons with `aria-pressed`. The column chooser is `details` + checkboxes, and the row-header column cannot be hidden. Paging is a `nav` with previous/next. | `test/data-table-a11y.cjs` (keyboard only) |
| Each change (sort, density, column, download) is spoken once through the view's live region. | `test/data-table-a11y.cjs` |
| Column choice (`cols=`) and density (`density=`) are screen URL parameters, so a saved view (#233) carries them. | `readUrl` / `writeUrl`, `test/data-table.mjs` |
| "Download these rows" is JSON holding the displayed rows, visible columns and order. It carries as_of, filters, model_version, snapshot_id and page, and `demo: true` plus a `-demo` filename for demo rows. Null values carry `<key>_status`. Whether a download is recorded in export history is decided under #234; spreadsheet formats are out of scope. | both tests |
| A wide table scrolls inside a region named by its caption, never the page. The region is a Tab stop only while it can scroll: the module follows the window, the text size and the content, also of HTML a page inserts itself. With `stickyHeader` the header stays visible; with `pinFirst` the row-header column holds the region's left edge. | `test/data-table-a11y.cjs` at 1280px, 390px and 200% zoom |
| No new table markup outside the module, subfolders such as `assets/js/pro/` included. The baseline may only shrink. | `test/table-markup-baseline.mjs`, `test/fixtures/table-markup-baseline.json` |

## Figures

Money is formatted from the decimal string, without floating-point arithmetic. A negative figure uses a true minus sign (−) before the currency sign.

| Quantity | For | Rule | Example |
|---|---|---|---|
| `usd` | a published size: capitalization, FDV | every digit the API sent; one decimal gains a second | `"1234.5"` → `$1,234.50`, `"4999999999"` → `$4,999,999,999` |
| `money` | a computed holding value | rounded to the cent, always two decimals; `unit` is the currency | `"1760.2495"` → `$1,760.25`, `"12.5"`, `EUR` → `12.50 EUR` |
| `percent` | a fraction 0–1 | one decimal; `.0` is left out | `"0.8578"` → `85.8%`, `1` → `100%` |

The portfolio analysis screen has no formatter of its own: it uses `money` and `percent`.

`money` and `round` are in `assets/js/table-money.js`. Load it after `data-table.js` on a page that shows computed amounts. Other pages do not load it, so they stay inside their page-weight budgets.

## Interaction cost baseline (no limit set)

These are fixture runs of `node test/data-table-a11y.cjs`: a complete table, a full render plus a client sort by a USD column, 5 runs each, median [min–max], in ms.
Runner: 4 vCPU Intel Xeon @ 2.10GHz, 16 GB, Chromium 158, Node 22, headless, in the cloud container on 2026-12-15.

| Rows | Render | Sort |
|---:|---:|---:|
| 100 | 14.6 [13.1–71.4] | 15.3 [12.9–19.2] |
| 500 | 45.2 [39.8–63.4] | 56 [40.3–62] |
| 1,000 | 89.8 [76.9–138.5] | 100.6 [83.2–161.2] |
| 2,500 | 214 [197.5–280.6] | 255.8 [210–311.2] |
| 5,000 | 629.9 [507.2–738.6] | 581.6 [476.2–1280.3] |

On this runner a client sort stays at or under about 100 ms up to 1,000 rows, and passes 250 ms from 2,500 rows. Paged API tables (25–100 rows) sit far below that. This is one runner profile, so no budget is proposed. Repeat the runs on the CI runner and on a mobile profile (#537) before setting a limit or deciding on virtualised rendering.

## Migration status

All six screens of #535 render through the module.

| Screen | Status |
|---|---|
| Asset detail (`research-asset.js`) | evidence and dimensions tables; dimensions is mounted, with client sort |
| Public index (`research-index.js`) | `plain`, `complete: false`. Rank, asset and severity are server sorts (`?sort=`); nothing is ordered in the browser. Keeps its card layout at 390px. The live API's sort parameter is still #217. |
| Comparison (`research-compare.js`) | `plain`, transposed: a row per measure and a column per asset, with `head` for the asset links and buttons |
| Watchlist (`asset-watchlist-page.js`), saved views (`views-list.js`) | `plain`, in the API's order, not sortable |
| Portfolio (`portfolio-analysis.js`) | positions, four concentration tables, assumptions and results; `foot` carries each denominator |
| Incident (`reviewer-incident.js`) | attribution (`foot` total) and by dimension (`span` for a dimension that could not be attributed) |

`plain` keeps a screen's existing layout and classes. Density, column choice and download stay off on these six: each is optional per table, and turning one on means mounting the table and loading the controls file.

Still counted in the baseline, and outside #535's six screens: `portfolio-import.js`, `reviewer-report.js`, and the admin and dashboard tables.
