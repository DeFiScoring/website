// Synthetic saved views for the #233 contract (GET /api/v1/views…), used by
// test/view-state.mjs and test/saved-views-a11y.cjs. One synthetic user. The
// "changes" count is computed here from the two research ranking snapshots
// (rows whose band or status differ), standing in for the server.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function build(fixDir) {
  const rk = (d) => ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(fixDir, "rankings-" + c + "-" + d + ".json"), "utf8")).rows);
  const a = Object.fromEntries(rk("2026-11-24").map((r) => [r.asset_id, r.rating])), b = rk("2026-12-01");
  const changedRows = b.filter((r) => a[r.asset_id] && (a[r.asset_id].band !== r.rating.band || a[r.asset_id].status !== r.rating.status)).length;
  const ids = b.slice(0, 3).map((r) => r.asset_id);
  const v = (o) => Object.assign({ params_schema_version: 2, pin_mode: "live", pinned_as_of: null, pinned_snapshot_id: null, retained: true, nearest_retained_as_of: null,
    is_default: false, last_opened_at: "2026-11-26T18:00:00Z", created_at: "2026-11-25T10:00:00Z" }, o);
  const views = [
    v({ id: "vw_low", kind: "index", name: "Low risk by name", params: { band: "low", sort: "name" } }),
    v({ id: "vw_pinned", kind: "index", name: "Moderate, 24 Nov", params: { band: "moderate" }, pin_mode: "pinned", pinned_as_of: "2026-11-24", pinned_snapshot_id: "ds-demo-2026-11-24" }),
    v({ id: "vw_old", kind: "index", name: "Old severity view", params_schema_version: 1, params: { rating_band: "elevated", sort: "severity_desc", network: "ethereum" } }),
    v({ id: "vw_gone", kind: "index", name: "October snapshot", params: { band: "high" }, pin_mode: "pinned", pinned_as_of: "2026-10-01", pinned_snapshot_id: "ds-demo-2026-10-01",
      retained: false, nearest_retained_as_of: "2026-11-24" }),
    v({ id: "vw_cmp", kind: "compare", name: "Top three", params_schema_version: 1, params: { ids: ids } }),
  ];
  return { views, ids, changedRows,
    answer: { views, quota: { key: "saved_views.count", used: views.length, limit: 20 } },
    changes: { since: "2026-11-26T18:00:00Z", changed_rows: changedRows, snapshot_from: "2026-11-24", snapshot_to: "2026-12-01" } };
}
module.exports = { build };
