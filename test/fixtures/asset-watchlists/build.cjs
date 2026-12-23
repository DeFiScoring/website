// Synthetic asset-watchlist API answers (#226) built from the research
// fixtures, so item ratings, ranks and caps are exactly what the index row
// shows for the same snapshot. Used by test/asset-watchlist.mjs and
// test/asset-watchlist-a11y.cjs. One synthetic user ("usr_demo_1"), no
// customer data.
//
// Response shape the client expects from GET /api/v1/watchlists/assets
// (contract in #226; the persistence owner may rename fields, and these tests
// will say which):
//   { user_id, quota: { key, used, limit }, last_visit_at,
//     lists: [{ list_id, name, created_at, items: [Item] }] }
//   Item: { asset_id, name, symbol, note, added_at, added_snapshot_id,
//     rating (same object as the index row), rating_at_added, rating_at_last_visit,
//     rank, rank_status, rank_reason, cap_usd, cap_as_of, cap_status,
//     coverage_state ("ok" | "lost"), coverage_since, lifecycle }
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function build(fixDir) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(fixDir, f), "utf8"));
  const asset = (sym, pick) => {
    const files = fs.readdirSync(path.join(fixDir, "assets")).filter((f) => f.endsWith(".json"));
    const all = files.map((f) => read("assets/" + f)).filter((d) => d.asset.symbol === sym);
    return pick ? all.find(pick) : all[0];
  };
  const rows = ["fungible", "rwa"].flatMap((c) => read(`rankings-${c}-2026-12-01.json`).rows);
  const row = (id) => rows.find((r) => r.asset_id === id);
  const at = (d, date) => d.snapshots[date] && d.snapshots[date].rating;
  const brief = (g) => g && { value: g.value, band: g.band, status: g.status, snapshot_id: g.snapshot_id, as_of: g.as_of, model_version: g.model_version };

  function item(d, extra) {
    const r = row(d.asset.asset_id) || {};
    return Object.assign({
      asset_id: d.asset.asset_id, name: d.asset.name, symbol: d.asset.symbol, note: null,
      added_at: "2026-11-24T09:00:00Z", added_snapshot_id: "ds-demo-2026-11-24",
      rating: r.rating || (at(d, "2026-12-01") || null),
      rating_at_added: brief(at(d, "2026-11-24")), rating_at_last_visit: brief(at(d, "2026-11-24")),
      rank: r.rank == null ? null : r.rank, rank_status: r.rank_status || "unranked", rank_reason: r.rank_reason || null,
      cap_usd: r.cap_usd || null, cap_as_of: r.cap_as_of || null, cap_status: r.cap_status || "unavailable",
      coverage_state: "ok", coverage_since: null, lifecycle: d.asset.lifecycle || { status: "active" },
    }, extra || {});
  }

  const AUR = asset("AUR", (d) => !/Bridged/.test(d.asset.name));
  const TWC = asset("TWC"), FLX = asset("FLX"), TBL = asset("TBL26"), MIN = asset("MIN"), CVO = asset("CVO");
  const KELOLD = asset("KEL", (d) => d.asset.lifecycle && d.asset.lifecycle.status === "tombstoned");

  const full = {
    user_id: "usr_demo_1",
    quota: { key: "asset_watchlist.size", used: 7, limit: 50 },
    last_visit_at: "2026-11-26T18:00:00Z",
    lists: [
      { list_id: "awl_demo_core", name: "Core holdings", created_at: "2026-11-24T09:00:00Z", items: [
        item(AUR, { note: "Reference asset" }),
        item(TWC),
        item(FLX),
        item(KELOLD, { rating: null, rating_at_added: null, rating_at_last_visit: null, rank: null, rank_status: "unranked", rank_reason: "tombstoned",
          cap_usd: null, cap_as_of: null, cap_status: "unavailable" }),
      ] },
      { list_id: "awl_demo_watch", name: "Under review", created_at: "2026-11-25T10:00:00Z", items: [
        item(TBL),
        item(MIN),
        item(CVO, { coverage_state: "lost", coverage_since: "2026-12-02T06:00:00Z", rating_at_last_visit: null }),
      ] },
    ],
  };
  const emptyList = { user_id: "usr_demo_1", quota: { key: "asset_watchlist.size", used: 0, limit: 50 }, last_visit_at: null,
    lists: [{ list_id: "awl_demo_new", name: "New list", created_at: "2026-12-09T09:00:00Z", items: [] }] };
  const noLists = { user_id: "usr_demo_1", quota: { key: "asset_watchlist.size", used: 0, limit: 50 }, last_visit_at: null, lists: [] };
  const atLimit = JSON.parse(JSON.stringify(full));
  atLimit.quota = { key: "asset_watchlist.size", used: 7, limit: 7 };

  // The legacy widget's localStorage payload (assets/js/watchlist.js on main):
  // key "defi.watchlist.<wallet>", items { item, kind, label, added_at }.
  const legacyLocal = {
    key: "defi.watchlist.anon",
    items: [
      { item: "aurelia", kind: "protocol", label: "Aurelia", added_at: 1764000000000 },
      { item: "USDX", kind: "token", label: "USDX", added_at: 1764000001000 },
      { item: "ethereum:0x000000000000000000000000000000000000dead", kind: "token", label: null, added_at: 1764000002000 },
    ],
  };
  const importPreview = {
    dry_run: true,
    imported: [{ source_item: "aurelia", asset_id: AUR.asset.asset_id, name: AUR.asset.name, symbol: AUR.asset.symbol }],
    unmatched: [
      { source_item: "USDX", reason: "ambiguous", detail: "Matches more than one asset; pick it from the index instead." },
      { source_item: "ethereum:0x000000000000000000000000000000000000dead", reason: "unknown_asset", detail: "No asset with this contract is in the dataset." },
    ],
  };
  return { full, emptyList, noLists, atLimit, legacyLocal, importPreview, ids: { AUR: AUR.asset.asset_id, TWC: TWC.asset.asset_id, FLX: FLX.asset.asset_id,
    TBL: TBL.asset.asset_id, MIN: MIN.asset.asset_id, CVO: CVO.asset.asset_id, KELOLD: KELOLD.asset.asset_id } };
}

module.exports = { build };
