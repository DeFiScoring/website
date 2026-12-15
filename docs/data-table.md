# Shared accessible table (#535)

`assets/js/data-table.js` exposes `window.DefiTable`, the one table module for research and workflow screens.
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

## Rules

| Rule | Where enforced |
|---|---|
| One formatter per quantity: `fmt(v, "usd" \| "percent" \| "severity" \| "count" \| "number", unit)`. USD keeps every digit of the API's decimal string. Missing → `null` → a status cell, never `0`. | `test/data-table.mjs` ("same fixture value renders identically on three tables") |
| A paged table (`complete !== true`) is never sorted or filtered in the browser. Only columns with `serverSort` are sortable there, and they call the screen's `onSort`. | `test/data-table.mjs`, `test/data-table-a11y.cjs` ("shuffled API page renders as given") |
| A complete table sorts client-side. Missing, withheld and unavailable values go last in both directions, and ties keep API order. | both tests |
| The caption carries the title, as-of (UTC) and "showing N of denominator". Column headers are `th[scope=col]`, and the identifying column is `th[scope=row]`. | `test/data-table.mjs` |
| Sort uses `aria-sort` on the header and a real button. Density is buttons with `aria-pressed`. The column chooser is `details` + checkboxes, and the row-header column cannot be hidden. Paging is a `nav` with previous/next. | `test/data-table-a11y.cjs` (keyboard only) |
| Each change (sort, density, column, download) is spoken once through the view's live region. | `test/data-table-a11y.cjs` |
| Column choice (`cols=`) and density (`density=`) are screen URL parameters, so a saved view (#233) carries them. | `readUrl` / `writeUrl`, `test/data-table.mjs` |
| "Download these rows" is JSON holding the displayed rows, visible columns and order. It carries as_of, filters, model_version, snapshot_id and page, and `demo: true` plus a `-demo` filename for demo rows. Null values carry `<key>_status`. Whether a download is recorded in export history is decided under #234; spreadsheet formats are out of scope. | both tests |
| A wide table scrolls inside a focusable region named by its caption, never the page. With `stickyHeader` the header stays visible; with `pinFirst` the row-header column holds the region's left edge. | `test/data-table-a11y.cjs` at 1280px, 390px and 200% zoom |
| No new table markup outside the module. The baseline may only shrink. | `test/table-markup-baseline.mjs`, `test/fixtures/table-markup-baseline.json` |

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

| Screen | Owner | Status |
|---|---|---|
| Asset detail, evidence table (`research-asset.js`) | S11 | **through the module** (`research-asset-a11y` 141/141) |
| Asset detail, dimensions table | S11 | **through the module, mounted**: client sort on severity, weight and contribution (complete list, opens in published order); weight and contribution shown exactly as published. No row download here: the asset page's export goes through S14's licence register (`research-export.js`). (`research-asset-a11y` 171/171) |
| Public index (`research-index.js`) | S11 | not yet. It needs a server sort contract first (#217, see `docs/research-route-map.md`). Its 390px card layout must be kept or replaced deliberately. |
| Comparison (`research-compare.js`) | S11 | not yet. The table is transposed (dimensions × assets), so it needs a `transpose` option or stays a documented exception. |
| Watchlist (`asset-watchlist.js`) | S12/S13 | adoption patch to the owner. Its cap is formatted with `toLocaleString` and must use `DefiTable.fmt(v, "usd")`. |
| Saved views (`views-list.js`) | S12/S13 | adoption patch to the owner |
| Portfolio (`portfolio-analysis.js`, `portfolio-import.js`) | S12 | adoption patch to the owner |
| Incident (`reviewer-incident.js`, `reviewer-report.js`) | S13 | adoption patch to the owner |
| Admin and dashboard tables | their owners | counted in the baseline; not in #535's six screens |
