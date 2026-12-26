// Asset watchlists client (#226), without a browser: the fixture builder
// agrees with the research fixtures, each item state is classified as the
// issue lists it, the change-since text never invents a value, the legacy
// browser list is read and never written, and the client never stores a list
// in the browser or calls a route outside the #226 contract.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { build } = require("./fixtures/asset-watchlists/build.cjs");
let failed = 0, checked = 0;
function check(name, cond, detail) {
  checked++;
  if (!cond) failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const FIX = path.join(root, "assets/fixtures/research");
const F = build(FIX);
const js = (f) => fs.readFileSync(path.join(root, "assets/js", f), "utf8");

let fetchImpl = async () => { throw new Error("offline"); };
const sb = { window: {}, fetch: (...a) => fetchImpl(...a) };
sb.window.fetch = sb.fetch;
vm.createContext(sb);
for (const f of ["access-state.js", "watchlist-changes.js", "asset-watchlist.js", "watch-action.js"]) vm.runInContext(js(f), sb);
const W = sb.window.DefiWatchlist, A = sb.window.DefiAccess, DW = sb.window.DefiWatch, WC = sb.window.DefiWatchlistChanges;

// ── Fixtures ─────────────────────────────────────────────────────────────
const rows = ["fungible", "rwa"].flatMap((c) => JSON.parse(fs.readFileSync(path.join(FIX, `rankings-${c}-2026-12-01.json`), "utf8")).rows);
const items = F.full.lists.flatMap((l) => l.items);
check("fixture: two lists, seven items, quota used = item count", F.full.lists.length === 2 && items.length === 7 && F.full.quota.used === 7, F.full.quota);
check("fixture: each item's rating is the index row's rating object", items.filter((i) => i.rating).every((i) => JSON.stringify(i.rating) === JSON.stringify((rows.find((r) => r.asset_id === i.asset_id) || {}).rating)), null);
const kel = items.find((i) => i.asset_id === F.ids.KELOLD);
check("fixture: tombstoned item kept, its successor is a real fixture asset", kel && kel.lifecycle.status === "tombstoned" && fs.existsSync(path.join(FIX, "assets", kel.lifecycle.successor_id + ".json")), kel && kel.lifecycle);
check("fixture: synthetic only (no email, wallet address or person)", !/@|0x[0-9a-f]{10}/i.test(JSON.stringify(F.full)) && F.full.user_id === "usr_demo_1", null);
check("fixture: import preview has one imported and two unmatched with reasons", F.importPreview.imported.length === 1 && F.importPreview.unmatched.length === 2 && F.importPreview.unmatched.every((u) => u.reason), F.importPreview);

// ── Item states ──────────────────────────────────────────────────────────
const v = (id) => W.itemView(items.find((i) => i.asset_id === id));
const flags = (id) => v(id).flags.map((f) => f.state + ":" + f.text);
const aur = v(F.ids.AUR);
check("rated: rank, cap and a dated change since added and since last visit", /^#\d+$/.test(aur.rank) && /^\$[\d,]+$/.test(aur.cap) &&
  /^\d+ → \d+ \([+−±]\d+\) since added 2026-11-24/.test(aur.sinceAdded) && /since last visit 2026-11-24/.test(aur.sinceVisit) && !aur.flags.length, aur);
{
  const both = aur.sinceBoth || "", item = items.find((i) => i.asset_id === F.ids.AUR);
  const last = (change) => W.itemView({ ...item, rating_at_last_visit: { ...item.rating_at_last_visit, ...change } });
  check("added and last visit compare with the same published rating: one dated sentence for both",
    /^\d+ → \d+ \([+−±]\d+\) since added and last visit 2026-11-24/.test(both) && both === aur.sinceAdded.replace("since added ", "since added and last visit "), aur);
  check("another date, figure or band at the last visit: two sentences, none dropped",
    [{ as_of: "2026-11-30T00:00:00Z" }, { value: item.rating_at_last_visit.value + 1 }, { band: "severe" }].every((c) => { const x = last(c); return x.sinceBoth === null && x.sinceAdded && x.sinceVisit; }) &&
    W.itemView({ ...item, rating_at_last_visit: null }).sinceBoth === null && W.itemView({ ...item, rating_at_added: null }).sinceBoth === null, null);
}
check("withheld (reviewer): flagged withheld, change says not scored", flags(F.ids.FLX).includes("withheld:Not scored") && v(F.ids.FLX).sinceAdded === "not scored now; rated at added 2026-11-24" && !/\d+\/100/.test(v(F.ids.FLX).sinceAdded), [flags(F.ids.FLX), v(F.ids.FLX).sinceAdded]);
check("stale: cap stale flagged", flags(F.ids.TWC).includes("stale:Cap stale"), flags(F.ids.TWC));
check("partially assessed: flagged partial", flags(F.ids.TBL).includes("partial:Partially assessed"), flags(F.ids.TBL));
check("unranked: rank says why, flagged", /^Unranked/.test(v(F.ids.MIN).rank) && flags(F.ids.MIN).some((f) => /Unranked/.test(f)), [v(F.ids.MIN).rank, flags(F.ids.MIN)]);
check("coverage lost: flagged with the date", flags(F.ids.CVO).includes("unavailable:Coverage lost since 2026-12-02") && v(F.ids.CVO).sinceVisit === null, flags(F.ids.CVO));
const kv = v(F.ids.KELOLD);
check("tombstoned: successor named, no rating change invented", kv.tombstoned && kv.successor && kv.successor.id === kel.lifecycle.successor_id && kv.sinceAdded === null && /Unranked/.test(kv.rank), kv);

// ── what the route leaves out, and the summary since the last visit ──────
const plain = W.itemView({ asset_id: "ast_x", name: "X", symbol: "X", rating: { value: 30, band: "moderate", as_of: "2026-12-01" }, rating_at_added: null });
check("rank and cap not sent: said so, never 'Unranked' or 'No cap published'", plain.rank === "Rank not loaded" && plain.cap === "Cap not loaded" && plain.flags.map((f) => f.text).join() === "Rank not loaded", plain);
check("a ticker that is also the name is shown once", plain.name === "X" && plain.symbol === "", plain);
const unread = W.itemView({ asset_id: "ast_x", rating_unavailable: "integrity_error", rank_status: "ranked", rank: 1 });
check("a rating that could not be read is flagged, with no change text", unread.sinceAdded === null && unread.sinceVisit === null && unread.flags.map((f) => f.text).join() === "Rating not loaded", unread);
const g = (value, more) => ({ value, band: "moderate", as_of: "2026-12-01", ...more });
const CH = [["a", 30, 45], ["b", 45, 30], ["c", 30, 30], ["d", 30, null], ["e", null, 30], ["f", null, null]].map(([asset_id, was, is]) => ({ asset_id, rating: g(is), rating_at_last_visit: g(was) }));
CH.push({ asset_id: "g", rating: g(30), rating_at_last_visit: null }, { asset_id: "h", rating_unavailable: "store_unavailable" }, { asset_id: "i", rating: g(1), rating_at_last_visit: g(2), lifecycle: { status: "tombstoned" } });
const sum = WC.changes([{ items: CH }, { items: [CH[0]] }], Date.parse("2026-12-01T18:00:00Z"));
check("changes: each asset once; not comparable is never counted as unchanged; retired ones left out",
  JSON.stringify(sum) === JSON.stringify({ total: 8, higher: 1, lower: 1, same: 1, lost: 1, back: 1, unknown: 3 }), sum);
check("changesText: dated, in words", WC.changesText(sum, Date.parse("2026-12-01T18:00:00Z")) === "Since your last visit (2026-12-01 18:00 UTC): 1 with a higher risk severity, 1 with a lower risk severity, 1 no longer scored, 1 scored again, 1 unchanged, 3 that cannot be compared.", WC.changesText(sum, Date.parse("2026-12-01T18:00:00Z")));
check("no earlier visit: no summary", WC.changes([{ items: CH }], null) === null);
check("sinceText: a model change is named beside the difference", /the model changed too, so part of this may be the method/.test(W.sinceText(g(30, { model_version: "m@1" }), g(40, { model_version: "m@2" }), "added")));
check("sinceText: no difference under a changed model claims no part of one", /\(±0\) since added 2026-12-01; the model changed too$/.test(W.sinceText(g(30, { model_version: "m@1" }), g(30, { model_version: "m@2" }), "added")));
check("sinceText: a corrected earlier figure is named", /the earlier figure was corrected later/.test(W.sinceText(g(30, { corrected: true }), g(40), "added")));

// ── sinceText ────────────────────────────────────────────────────────────
const r1 = { value: 30, band: "moderate", as_of: "2026-11-24T00:00:00Z" }, r2 = { value: 41, band: "elevated", as_of: "2026-12-01T00:00:00Z" };
check("sinceText: difference of two published values, with band change", W.sinceText(r1, r2, "added") === "30 → 41 (+11) since added 2026-11-24; band Moderate risk → Elevated risk", W.sinceText(r1, r2, "added"));
check("sinceText: no change shows ±0", /\(±0\)/.test(W.sinceText(r1, { ...r1 }, "added")), null);
check("sinceText: no earlier rating is said, not guessed", W.sinceText(null, r2, "added") === "added: no earlier rating recorded", null);
check("sinceText: unscored earlier side is named", W.sinceText({ ...r1, value: null }, r2, "added") === "not scored → 41/100 since added 2026-11-24", W.sinceText({ ...r1, value: null }, r2, "added"));
check("sinceText: unscored now prints no earlier number", W.sinceText(r1, { ...r2, value: null }, "added") === "not scored now; rated at added 2026-11-24", W.sinceText(r1, { ...r2, value: null }, "added"));

// ── Legacy browser list ──────────────────────────────────────────────────
const store = { "defi.watchlist.anon": JSON.stringify(F.legacyLocal.items), "defi.watchlist.0xabc": "not json", "other.key": "[]" };
const fake = { get length() { return Object.keys(store).length; }, key: (i) => Object.keys(store)[i], getItem: (k) => store[k],
  setItem: () => { throw new Error("must not write"); }, removeItem: () => { throw new Error("must not remove"); } };
const leg = W.legacyItems(fake);
check("legacy: reads the old widget's items, skips non-JSON and other keys, writes nothing", leg.length === 3 && leg[0].item === "aurelia", leg);
check("legacy: no storage → nothing", W.legacyItems(null).length === 0, null);

// ── Client rules (lint) ──────────────────────────────────────────────────
const src = js("watchlist-changes.js") + js("asset-watchlist.js") + js("asset-watchlist-page.js") + js("watch-action.js");
check("client never writes to browser storage", !/localStorage\.(setItem|removeItem|clear)|sessionStorage|indexedDB|document\.cookie\s*=/.test(src), null);
const urls = [...src.matchAll(/["'](\/api\/[^"']*)["']/g)].map((m) => m[1]);
check("client calls only /api/v1/watchlists/assets…", urls.length >= 1 && urls.every((u) => u.startsWith("/api/v1/watchlists/assets")), urls);
check("every request sends credentials (session) and no API key", /credentials: "include"/.test(src) && !/x-api-key|authorization/i.test(src), null);

// ── api() and refusals ───────────────────────────────────────────────────
fetchImpl = async () => { throw new Error("offline"); };
const off = await W.api("GET", "");
check("api(): network failure is status 0, never throws", off.ok === false && off.status === 0, off);
fetchImpl = async (u, o) => ({ ok: false, status: 402, json: async () => ({ error: "limit_reached", quota_key: "asset_watchlist.size", used: 50, limit: 50 }), url: u, o });
const lim = await W.api("PUT", "/awl_x/items/ast_y", {});
check("api(): 402 limit_reached reads as quota_exhausted with the asset-watchlist key", A.reason(lim) === "quota_exhausted" && /50 of 50 assets on asset watchlists/.test(A.html(lim)), A.html(lim));
let seen = null;
fetchImpl = async (u, o) => { seen = { u, o }; return { ok: true, status: 200, json: async () => ({}) }; };
await W.api("PUT", "/awl_x/items/ast_y", {});
check("api(): PUT goes to the item route with JSON and credentials", seen.u === "/api/v1/watchlists/assets/awl_x/items/ast_y" && seen.o.method === "PUT" && seen.o.credentials === "include" && seen.o.headers["content-type"] === "application/json", seen);

// ── Watch markup ─────────────────────────────────────────────────────────
const h = DW.html({ asset_id: "ast_1", name: "<b>X</b>" });
check("Watch: a closed <details> with a named summary; nothing fetched until opened", /^<details class="defi-watch" data-watch="ast_1"/.test(h) && !/ open/.test(h) && /Watch<span class="defi-sr-only"> &lt;b&gt;X/.test(h), h);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
suiteResult(checked - failed, failed);
process.exit(failed ? 1 : 0);
